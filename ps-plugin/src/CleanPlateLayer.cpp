// CleanPlateLayer.8li — 隐藏常驻 Photoshop Automation 助手
// 职责：配合 CleanPlate.8bf 实现「新建图层（非破坏性）」返回工作流：
//   1. 优先由 CleanPlate.8bf 在退出前通过 CleanPlateLayer_PostApply() 调用 PostCommand
//      排入 Photoshop 主事件循环（零多余历史记录、零原图层拷贝）；
//   2. 若宿主拒绝滤镜期 PostCommand，自动降级为 AddNotify 监听 CleanPlate.8bf 完成事件；
//   3. 在单条 SuspendHistory("CleanPlate") 事务内复制当前图层并命名为 "CleanPlate"
//      （背景层自动解锁为普通像素层，智能对象则直通智能滤镜），随后静默调用
//      CleanPlate.8bf 把修复结果 bit 级精准写入新建图层。

#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#include <cstdarg>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <mutex>
#include <string>

#include "PIActionsPlugIn.h"
#include "PITerminology.h"
#include "PIStringTerminology.h"
#include "ASZStringSuite.h"
#include "SPInterf.h"

#include "CleanPlateShared.h"

namespace fs = std::filesystem;

static SPBasicSuite*               gSPBasic          = nullptr;
static SPPluginRef                 gPlugInRef        = nullptr;
static const PSActionControlProcs* gActionControl    = nullptr;
static const PSActionDescriptorProcs* gActionDesc    = nullptr;
static const PSActionReferenceProcs*  gActionRef     = nullptr;
static const ASZStringSuite1*      gZString          = nullptr;

static int32 gControlVer = 0;
static int32 gDescVer    = 0;
static int32 gRefVer     = 0;
static int32 gZStrVer    = 0;

static DescriptorEventID gFilterEventID = 0;
static DescriptorEventID gAutoEventID   = 0;
static bool gNotifierRegistered = false;
static bool gInApply            = false;

static std::mutex  gQueueMu;
static std::string gQueuedApplyDir;

// ------------------------------------------------------------------ 诊断日志

static void LayerLog(const char* fmt, ...) {
    wchar_t tmp[MAX_PATH] = {};
    if (GetTempPathW(MAX_PATH, tmp) == 0) return;
    fs::path lp = fs::path(tmp) / L"CleanPlatePS.log";
    FILE* f = nullptr;
    if (_wfopen_s(&f, lp.c_str(), L"a") != 0 || !f) return;

    SYSTEMTIME st{};
    GetLocalTime(&st);
    fprintf(f, "[%02d:%02d:%02d.%03d] [Layer8li] ", st.wHour, st.wMinute, st.wSecond, st.wMilliseconds);
    va_list ap;
    va_start(ap, fmt);
    vfprintf(f, fmt, ap);
    va_end(ap);
    fprintf(f, "\n");
    fclose(f);
}

static std::wstring Utf8ToWide(const std::string& s) {
    if (s.empty()) return {};
    int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0);
    if (n <= 0) return {};
    std::wstring out(n, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), out.data(), n);
    return out;
}

// ------------------------------------------------------------------ Suite 管理

static bool AcquireSuites() {
    if (!gSPBasic) return false;
    if (!gActionControl) {
        const int32 vers[] = { kPSActionControlSuiteVersion, kPSActionControlSuiteVersion4, kPSActionControlSuiteVersion3, kPSActionControlSuiteVersion2 };
        for (int32 v : vers) {
            const void* ptr = nullptr;
            if (gSPBasic->AcquireSuite(kPSActionControlSuite, v, &ptr) == kSPNoError && ptr) {
                gActionControl = reinterpret_cast<const PSActionControlProcs*>(ptr);
                gControlVer = v;
                break;
            }
        }
    }
    if (!gActionDesc) {
        const int32 vers[] = { kPSActionDescriptorSuiteVersion, kPSActionDescriptorSuiteVersion3, kPSActionDescriptorSuiteVersion2 };
        for (int32 v : vers) {
            const void* ptr = nullptr;
            if (gSPBasic->AcquireSuite(kPSActionDescriptorSuite, v, &ptr) == kSPNoError && ptr) {
                gActionDesc = reinterpret_cast<const PSActionDescriptorProcs*>(ptr);
                gDescVer = v;
                break;
            }
        }
    }
    if (!gActionRef) {
        const int32 vers[] = { kPSActionReferenceSuiteVersion, kPSActionReferenceSuitePrevVersion };
        for (int32 v : vers) {
            const void* ptr = nullptr;
            if (gSPBasic->AcquireSuite(kPSActionReferenceSuite, v, &ptr) == kSPNoError && ptr) {
                gActionRef = reinterpret_cast<const PSActionReferenceProcs*>(ptr);
                gRefVer = v;
                break;
            }
        }
    }
    if (!gZString) {
        const void* ptr = nullptr;
        if (gSPBasic->AcquireSuite(kASZStringSuite, kASZStringSuiteVersion1, &ptr) == kSPNoError && ptr) {
            gZString = reinterpret_cast<const ASZStringSuite1*>(ptr);
            gZStrVer = kASZStringSuiteVersion1;
        }
    }
    return gActionControl && gActionDesc && gActionRef;
}

static void ReleaseSuites() {
    if (!gSPBasic) return;
    if (gZString && gZStrVer) {
        gSPBasic->ReleaseSuite(kASZStringSuite, gZStrVer);
        gZString = nullptr;
        gZStrVer = 0;
    }
    if (gActionRef && gRefVer) {
        gSPBasic->ReleaseSuite(kPSActionReferenceSuite, gRefVer);
        gActionRef = nullptr;
        gRefVer = 0;
    }
    if (gActionDesc && gDescVer) {
        gSPBasic->ReleaseSuite(kPSActionDescriptorSuite, gDescVer);
        gActionDesc = nullptr;
        gDescVer = 0;
    }
    if (gActionControl && gControlVer) {
        gSPBasic->ReleaseSuite(kPSActionControlSuite, gControlVer);
        gActionControl = nullptr;
        gControlVer = 0;
    }
}

static std::string ReadDescString(PIActionDescriptor desc, DescriptorKeyID key) {
    if (!desc || !gActionDesc) return {};
    Boolean has = FALSE;
    if (gActionDesc->HasKey(desc, key, &has) != noErr || !has) return {};
    uint32 len = 0;
    if (gActionDesc->GetStringLength(desc, key, &len) != noErr || len == 0 || len > 4096) return {};
    std::string out(len, '\0');
    if (gActionDesc->GetString(desc, key, out.data(), len + 1) != noErr) return {};
    return out;
}

// ------------------------------------------------------------------ 图层操作

static bool IsActiveLayerSmartObject() {
    if (!gActionControl || !gActionDesc || !gActionRef) return false;
    DescriptorKeyID soKey = 0;
    if (gActionControl->StringIDToTypeID(ksmartObjectStr, &soKey) != noErr || soKey == 0) {
        return false;
    }
    PIActionReference ref = nullptr;
    if (gActionRef->Make(&ref) != noErr || !ref) return false;

    gActionRef->PutProperty(ref, classProperty, soKey);
    gActionRef->PutEnumerated(ref, classLayer, typeOrdinal, enumTarget);

    PIActionDescriptor res = nullptr;
    OSErr err = gActionControl->Get(&res, ref);
    gActionRef->Free(ref);

    bool isSO = false;
    if (err == noErr && res) {
        Boolean has = FALSE;
        if (gActionDesc->HasKey(res, soKey, &has) == noErr && has) {
            isSO = true;
        }
        gActionDesc->Free(res);
    }
    return isSO;
}

static OSErr DuplicateTargetLayer(const char* newLayerName) {
    PIActionDescriptor desc = nullptr;
    PIActionDescriptor res  = nullptr;
    PIActionReference  ref  = nullptr;

    OSErr err = gActionDesc->Make(&desc);
    if (err != noErr) return err;
    err = gActionRef->Make(&ref);
    if (err != noErr) {
        gActionDesc->Free(desc);
        return err;
    }

    gActionRef->PutEnumerated(ref, classLayer, typeOrdinal, enumTarget);
    gActionDesc->PutReference(desc, keyNull, ref);
    gActionDesc->PutString(desc, keyName, newLayerName);

    err = gActionControl->Play(&res, eventDuplicate, desc, plugInDialogSilent);
    if (res) gActionDesc->Free(res);
    gActionRef->Free(ref);
    gActionDesc->Free(desc);
    return err;
}

static void DeleteTargetLayer() {
    PIActionDescriptor desc = nullptr;
    PIActionDescriptor res  = nullptr;
    PIActionReference  ref  = nullptr;
    if (gActionDesc->Make(&desc) != noErr) return;
    if (gActionRef->Make(&ref) != noErr) {
        gActionDesc->Free(desc);
        return;
    }
    gActionRef->PutEnumerated(ref, classLayer, typeOrdinal, enumTarget);
    gActionDesc->PutReference(desc, keyNull, ref);
    (void)gActionControl->Play(&res, eventDelete, desc, plugInDialogSilent);
    if (res) gActionDesc->Free(res);
    gActionRef->Free(ref);
    gActionDesc->Free(desc);
}

struct ApplyContext {
    std::string dirUtf8;
    bool shouldDuplicate = true;
    SPErr err = kSPNoError;
};

static SPErr SuspendApplyProc(void* raw) {
    auto* ctx = reinterpret_cast<ApplyContext*>(raw);
    if (!ctx) return kSPBadParameterError;

    bool duplicated = false;
    if (ctx->shouldDuplicate) {
        OSErr dupErr = DuplicateTargetLayer("CleanPlate");
        LayerLog("DuplicateTargetLayer -> err=%d", (int)dupErr);
        if (dupErr != noErr) {
            ctx->err = dupErr;
            return dupErr;
        }
        duplicated = true;
    }

    PIActionDescriptor applyDesc = nullptr;
    PIActionDescriptor applyRes  = nullptr;
    OSErr err = gActionDesc->Make(&applyDesc);
    if (err == noErr && applyDesc) {
        gActionDesc->PutString(applyDesc, cleanplate::kKeyApplyDir, ctx->dirUtf8.c_str());
        err = gActionControl->Play(&applyRes, gFilterEventID, applyDesc, plugInDialogSilent);
        LayerLog("Play(CleanPlate silent apply) -> err=%d", (int)err);
        if (applyRes) gActionDesc->Free(applyRes);
        gActionDesc->Free(applyDesc);
    }

    if (err != noErr && duplicated) {
        LayerLog("Apply failed (%d), rolling back duplicated layer", (int)err);
        DeleteTargetLayer();
    }

    ctx->err = err;
    return err;
}

static SPErr CreateLayerAndApply(const std::string& dirUtf8) {
    if (dirUtf8.empty()) return kSPNoError;

    fs::path dirPath = fs::path(Utf8ToWide(dirUtf8));
    std::error_code ec;
    if (!fs::exists(dirPath / L"apply_meta.bin", ec) || !fs::exists(dirPath / L"out_rgb.bin", ec)) {
        LayerLog("Skip stale/missing dir: %s", dirUtf8.c_str());
        return kSPNoError;
    }

    struct CleanupGuard {
        fs::path p;
        ~CleanupGuard() {
            std::error_code e;
            fs::remove_all(p, e);
        }
    } dirGuard{dirPath};

    if (gInApply) {
        LayerLog("Re-entrancy guard blocked nested apply");
        return kSPNoError;
    }
    struct BusyGuard {
        bool& f;
        BusyGuard(bool& flag) : f(flag) { f = true; }
        ~BusyGuard() { f = false; }
    } busyGuard(gInApply);

    if (!AcquireSuites() || gFilterEventID == 0) {
        LayerLog("CreateLayerAndApply aborted: suites not ready");
        return kSPBadParameterError;
    }

    ApplyContext ctx;
    ctx.dirUtf8 = dirUtf8;
    ctx.shouldDuplicate = !IsActiveLayerSmartObject();
    LayerLog("CreateLayerAndApply: dir=%s shouldDuplicate=%d", dirUtf8.c_str(), ctx.shouldDuplicate ? 1 : 0);

    PIActionReference docRef = nullptr;
    ASZString zName = nullptr;
    if (gActionRef->Make(&docRef) == noErr && docRef &&
        gZString && gZString->MakeFromCString("CleanPlate", 10, &zName) == kSPNoError && zName) {
        gActionRef->PutEnumerated(docRef, classDocument, typeOrdinal, enumTarget);
        (void)gActionControl->SuspendHistory(docRef, SuspendApplyProc, &ctx, zName);
        gZString->Release(zName);
        gActionRef->Free(docRef);
    } else {
        if (docRef) gActionRef->Free(docRef);
        SuspendApplyProc(&ctx);
    }

    LayerLog("CreateLayerAndApply done: err=%d", (int)ctx.err);
    return ctx.err;
}

// ------------------------------------------------------------------ 回调与导出

static void OnFilterEvent(
    DescriptorEventID event,
    PIActionDescriptor descriptor,
    PIDialogRecordOptions /*options*/,
    void* /*data*/
) {
    try {
        if (gInApply || !descriptor) return;
        if (event != gFilterEventID) return;

        std::string pendingDir = ReadDescString(descriptor, cleanplate::kKeyPendingDir);
        if (pendingDir.empty()) return;

        LayerLog("OnFilterEvent (AddNotify fallback) triggered: %s", pendingDir.c_str());
        (void)CreateLayerAndApply(pendingDir);
    } catch (...) {
        LayerLog("OnFilterEvent exception");
    }
}

extern "C" __declspec(dllexport) int __cdecl CleanPlateLayer_PostApply(const char* dirUtf8) {
    try {
        if (!dirUtf8 || !dirUtf8[0]) return 0;
        if (!AcquireSuites() || !gPlugInRef || gAutoEventID == 0) {
            LayerLog("PostApply unavailable: suites/pluginRef/autoEvent missing");
            return 0;
        }
        if (gControlVer < kPSActionControlSuiteVersion || !gActionControl->PostCommand) {
            LayerLog("PostApply unavailable: controlVer=%d", (int)gControlVer);
            return 0;
        }

        PIActionDescriptor desc = nullptr;
        OSErr err = gActionDesc->Make(&desc);
        if (err != noErr || !desc) return 0;

        gActionDesc->PutString(desc, cleanplate::kKeyApplyDir, dirUtf8);
        {
            std::lock_guard<std::mutex> lk(gQueueMu);
            gQueuedApplyDir = dirUtf8;
        }

        uint32 cmdId = 0;
        err = gActionControl->PostCommand(
            gPlugInRef,
            gAutoEventID,
            desc,
            plugInDialogSilent,
            nullptr,
            nullptr,
            &cmdId
        );
        gActionDesc->Free(desc);

        LayerLog("PostCommand(CleanPlateLayer) -> err=%d cmdId=%u", (int)err, (unsigned)cmdId);
        if (err != noErr) {
            std::lock_guard<std::mutex> lk(gQueueMu);
            gQueuedApplyDir.clear();
            return 0;
        }
        return 1;
    } catch (...) {
        LayerLog("PostApply exception");
        return 0;
    }
}

static SPErr Startup() {
    if (!AcquireSuites()) {
        LayerLog("Startup FAILED: AcquireSuites returned false");
        return kSPNoError;
    }
    gActionControl->StringIDToTypeID(cleanplate::kFilterScopeString, &gFilterEventID);
    gActionControl->StringIDToTypeID(cleanplate::kAutoScopeString, &gAutoEventID);

    if (!gNotifierRegistered && gFilterEventID != 0) {
        OSErr err = gActionControl->AddNotify(gPlugInRef, gFilterEventID, OnFilterEvent, nullptr);
        if (err == noErr) {
            gNotifierRegistered = true;
        }
        LayerLog("Startup OK: ctrlVer=%d descVer=%d refVer=%d filterEv=%u autoEv=%u notifyErr=%d",
                 (int)gControlVer, (int)gDescVer, (int)gRefVer,
                 (unsigned)gFilterEventID, (unsigned)gAutoEventID, (int)err);
    }
    return kSPNoError;
}

static SPErr Shutdown() {
    if (gNotifierRegistered && gActionControl && gPlugInRef && gFilterEventID != 0) {
        (void)gActionControl->RemoveNotify(gPlugInRef, gFilterEventID);
        gNotifierRegistered = false;
    }
    LayerLog("Shutdown OK");
    ReleaseSuites();
    return kSPNoError;
}

extern "C" __declspec(dllexport) SPErr AutoPluginMain(
    const char* caller,
    const char* selector,
    void* message
) {
    SPErr error = kSPNoError;
    try {
        auto* basicMsg = reinterpret_cast<SPMessageData*>(message);
        if (!basicMsg || !basicMsg->basic) return kSPBadParameterError;

        gSPBasic = basicMsg->basic;
        gPlugInRef = basicMsg->self;

        if (gSPBasic->IsEqual(caller, kSPInterfaceCaller)) {
            if (gSPBasic->IsEqual(selector, kSPInterfaceStartupSelector)) {
                error = Startup();
            } else if (gSPBasic->IsEqual(selector, kSPInterfaceShutdownSelector)) {
                error = Shutdown();
            }
        } else if (gSPBasic->IsEqual(caller, kPSPhotoshopCaller)) {
            if (gSPBasic->IsEqual(selector, kPSDoIt)) {
                AcquireSuites();
                std::string dirUtf8;
                auto* actMsg = reinterpret_cast<PSActionsPlugInMessage*>(message);
                if (actMsg && actMsg->actionParameters && actMsg->actionParameters->descriptor) {
                    dirUtf8 = ReadDescString(actMsg->actionParameters->descriptor, cleanplate::kKeyApplyDir);
                }
                if (dirUtf8.empty()) {
                    std::lock_guard<std::mutex> lk(gQueueMu);
                    dirUtf8.swap(gQueuedApplyDir);
                } else {
                    std::lock_guard<std::mutex> lk(gQueueMu);
                    if (gQueuedApplyDir == dirUtf8) gQueuedApplyDir.clear();
                }
                LayerLog("AutoPluginMain(kPSDoIt): dir=%s", dirUtf8.c_str());
                error = CreateLayerAndApply(dirUtf8);
            }
        }
    } catch (...) {
        LayerLog("AutoPluginMain EXCEPTION");
        if (error == kSPNoError) error = kSPBadParameterError;
    }
    return error;
}
