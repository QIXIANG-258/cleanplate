// CleanPlate Photoshop Filter Plug-in (.8bf)
// 薄桥接层：把当前 PS 图层（8/16-bit RGB + 可选选区 + ICC）交给本地 CleanPlate 引擎，
// 通过原生 Edge WebView2 模态窗交互去杂物，再将修复区 bit 级精准写回 PS
// （默认配合 CleanPlateLayer.8li 新建非破坏性 "CleanPlate" 图层，也支持覆盖当前图层）。

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <objbase.h>

#include <algorithm>
#include <cstdarg>
#include <cstdint>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <sstream>
#include <string>
#include <vector>

#include "PIFilter.h"
#include "PIGeneral.h"
#include "PIAbout.h"
#include "PIActions.h"
#include "PITypes.h"

#include "BackendClient.h"
#include "CleanPlateShared.h"
#include "WebViewModal.h"

namespace fs = std::filesystem;

static HMODULE gDllModule = nullptr;

// ------------------------------------------------------------------ 轻量诊断日志

static void PluginLog(const char* fmt, ...) {
    wchar_t tmp[MAX_PATH] = {};
    if (GetTempPathW(MAX_PATH, tmp) == 0) return;
    fs::path lp = fs::path(tmp) / L"CleanPlatePS.log";
    FILE* f = nullptr;
    if (_wfopen_s(&f, lp.c_str(), L"a") != 0 || !f) return;

    SYSTEMTIME st{};
    GetLocalTime(&st);
    fprintf(f, "[%02d:%02d:%02d.%03d] ", st.wHour, st.wMinute, st.wSecond, st.wMilliseconds);
    va_list ap;
    va_start(ap, fmt);
    vfprintf(f, fmt, ap);
    va_end(ap);
    fprintf(f, "\n");
    fclose(f);
}

BOOL APIENTRY DllMain(HMODULE hModule, DWORD reason, LPVOID) {
    if (reason == DLL_PROCESS_ATTACH) {
        gDllModule = hModule;
        DisableThreadLibraryCalls(hModule);
    }
    return TRUE;
}

// ------------------------------------------------------------------ 32位坐标辅助
// ⚠ 关键：Adobe SDK 2027 在 C++ 下把 VRect/VPoint 改成了带构造函数的 int32_rect(left,top,right,bottom) / int32_point(h,v)，
// 与内存布局 (top,left,bottom,right) / (v,h) 顺序相反！一律用命名字段赋值，绝不用位置花括号初始化。

static VRect MakeVRect(int32 top, int32 left, int32 bottom, int32 right) {
    VRect r{};
    r.top = top;
    r.left = left;
    r.bottom = bottom;
    r.right = right;
    return r;
}

static VPoint MakeVPoint(int32 v, int32 h) {
    VPoint p{};
    p.v = v;
    p.h = h;
    return p;
}

static VRect GetFilterRect32(FilterRecord* fr) {
    if (fr->bigDocumentData && fr->bigDocumentData->PluginUsing32BitCoordinates) {
        return fr->bigDocumentData->filterRect32;
    }
    return MakeVRect(fr->filterRect.top, fr->filterRect.left, fr->filterRect.bottom, fr->filterRect.right);
}

static VPoint GetImageSize32(FilterRecord* fr) {
    if (fr->bigDocumentData && fr->bigDocumentData->PluginUsing32BitCoordinates) {
        return fr->bigDocumentData->imageSize32;
    }
    return MakeVPoint(fr->imageSize.v, fr->imageSize.h);
}

static void SetInRect32(FilterRecord* fr, const VRect& r) {
    if (fr->bigDocumentData && fr->bigDocumentData->PluginUsing32BitCoordinates) {
        fr->bigDocumentData->inRect32 = r;
    } else {
        fr->inRect.top = (int16)r.top;
        fr->inRect.left = (int16)r.left;
        fr->inRect.bottom = (int16)r.bottom;
        fr->inRect.right = (int16)r.right;
    }
}

static void SetOutRect32(FilterRecord* fr, const VRect& r) {
    if (fr->bigDocumentData && fr->bigDocumentData->PluginUsing32BitCoordinates) {
        fr->bigDocumentData->outRect32 = r;
    } else {
        fr->outRect.top = (int16)r.top;
        fr->outRect.left = (int16)r.left;
        fr->outRect.bottom = (int16)r.bottom;
        fr->outRect.right = (int16)r.right;
    }
}

static void SetMaskRect32(FilterRecord* fr, const VRect& r) {
    if (fr->bigDocumentData && fr->bigDocumentData->PluginUsing32BitCoordinates) {
        fr->bigDocumentData->maskRect32 = r;
    } else {
        fr->maskRect.top = (int16)r.top;
        fr->maskRect.left = (int16)r.left;
        fr->maskRect.bottom = (int16)r.bottom;
        fr->maskRect.right = (int16)r.right;
    }
}

static void ClearRects(FilterRecord* fr) {
    VRect z = MakeVRect(0, 0, 0, 0);
    SetInRect32(fr, z);
    SetOutRect32(fr, z);
    SetMaskRect32(fr, z);
    fr->inRect = {0, 0, 0, 0};
    fr->outRect = {0, 0, 0, 0};
    fr->maskRect = {0, 0, 0, 0};
}

static HWND GetPsParentHwnd(FilterRecord* fr) {
    if (!fr || !fr->platformData) return nullptr;
    auto* pd = reinterpret_cast<PlatformData*>(fr->platformData);
    return reinterpret_cast<HWND>(pd->hwnd);
}

static void ShowErrorBox(HWND parent, const std::string& utf8Msg) {
    std::wstring wmsg = cleanplate::Utf8ToWide(utf8Msg);
    MessageBoxW(parent, wmsg.c_str(), L"CleanPlate 滤镜", MB_OK | MB_ICONWARNING);
}

static std::string MakeJobId() {
    GUID g{};
    if (SUCCEEDED(CoCreateGuid(&g))) {
        char buf[32];
        sprintf_s(buf, "%08lx%04x", (unsigned long)g.Data1, (unsigned)g.Data2);
        return buf;
    }
    char buf[32];
    sprintf_s(buf, "ps%llu", (unsigned long long)GetTickCount64());
    return buf;
}

static bool WriteBytes(const fs::path& p, const void* data, size_t size) {
    std::ofstream ofs(p, std::ios::binary | std::ios::trunc);
    if (!ofs) return false;
    ofs.write(reinterpret_cast<const char*>(data), (std::streamsize)size);
    return ofs.good();
}

static bool ReadBytes(const fs::path& p, std::vector<uint8_t>& out, size_t expected) {
    std::ifstream ifs(p, std::ios::binary);
    if (!ifs) return false;
    out.resize(expected);
    ifs.read(reinterpret_cast<char*>(out.data()), (std::streamsize)expected);
    return ifs.gcount() == (std::streamsize)expected;
}

static void ReadCommitMeta(const fs::path& metaPath, std::string& outMode, int64_t& outChangedPixels) {
    outMode = "new_layer";
    outChangedPixels = -1;
    std::ifstream ifs(metaPath, std::ios::binary);
    if (!ifs) return;
    std::ostringstream ss;
    ss << ifs.rdbuf();
    std::string text = ss.str();

    // 简单稳健读取 {"output_mode":"new_layer","changed_pixels":12345}
    auto findStr = [&](const char* key) -> std::string {
        std::string needle = std::string("\"") + key + "\"";
        size_t pos = text.find(needle);
        if (pos == std::string::npos) return {};
        pos = text.find(':', pos + needle.size());
        if (pos == std::string::npos) return {};
        pos = text.find('"', pos + 1);
        if (pos == std::string::npos) return {};
        size_t end = text.find('"', pos + 1);
        if (end == std::string::npos) return {};
        return text.substr(pos + 1, end - pos - 1);
    };
    auto findInt = [&](const char* key) -> int64_t {
        std::string needle = std::string("\"") + key + "\"";
        size_t pos = text.find(needle);
        if (pos == std::string::npos) return -1;
        pos = text.find(':', pos + needle.size());
        if (pos == std::string::npos) return -1;
        pos++;
        while (pos < text.size() && (text[pos] == ' ' || text[pos] == '\t')) pos++;
        if (pos >= text.size() || (text[pos] < '0' || text[pos] > '9')) return -1;
        int64_t val = 0;
        while (pos < text.size() && text[pos] >= '0' && text[pos] <= '9') {
            val = val * 10 + (text[pos] - '0');
            pos++;
        }
        return val;
    };

    std::string m = findStr("output_mode");
    if (m == "new_layer" || m == "current_layer") outMode = m;
    int64_t cp = findInt("changed_pixels");
    if (cp >= 0) outChangedPixels = cp;
}

static void EnsureParamsHandle(FilterRecord* fr) {
    if (!fr->parameters && fr->handleProcs && fr->handleProcs->newProc) {
        fr->parameters = fr->handleProcs->newProc(sizeof(int32));
        if (fr->parameters && fr->handleProcs->lockProc && fr->handleProcs->unlockProc) {
            Ptr p = fr->handleProcs->lockProc(fr->parameters, FALSE);
            if (p) {
                *reinterpret_cast<int32*>(p) = 1;
                fr->handleProcs->unlockProc(fr->parameters);
            }
        }
    }
}

// ------------------------------------------------------------------ ActionDescriptor 辅助

static const PSActionDescriptorProcs* AcquireDescSuite(SPBasicSuite* sp, int32& outVer) {
    outVer = 0;
    if (!sp) return nullptr;
    const int32 vers[] = { kPSActionDescriptorSuiteVersion, kPSActionDescriptorSuiteVersion3, kPSActionDescriptorSuiteVersion2 };
    for (int32 v : vers) {
        const void* ptr = nullptr;
        if (sp->AcquireSuite(kPSActionDescriptorSuite, v, &ptr) == kSPNoError && ptr) {
            outVer = v;
            return reinterpret_cast<const PSActionDescriptorProcs*>(ptr);
        }
    }
    return nullptr;
}

static std::string ReadFilterDescString(FilterRecord* fr, DescriptorKeyID key) {
    if (!fr || !fr->descriptorParameters || !fr->descriptorParameters->descriptor || !fr->sSPBasic) {
        return {};
    }
    int32 ver = 0;
    const PSActionDescriptorProcs* ad = AcquireDescSuite(fr->sSPBasic, ver);
    if (!ad) return {};

    std::string result;
    PIActionDescriptor desc = nullptr;
    if (ad->HandleToDescriptor(fr->descriptorParameters->descriptor, &desc) == noErr && desc) {
        Boolean has = FALSE;
        if (ad->HasKey(desc, key, &has) == noErr && has) {
            uint32 len = 0;
            if (ad->GetStringLength(desc, key, &len) == noErr && len > 0 && len < 4096) {
                std::string s(len, '\0');
                if (ad->GetString(desc, key, s.data(), len + 1) == noErr) {
                    result = std::move(s);
                }
            }
        }
        ad->Free(desc);
    }
    fr->sSPBasic->ReleaseSuite(kPSActionDescriptorSuite, ver);
    return result;
}

static void ClearFilterDesc(FilterRecord* fr) {
    if (!fr || !fr->descriptorParameters) return;
    if (fr->descriptorParameters->descriptor && fr->handleProcs && fr->handleProcs->disposeProc) {
        fr->handleProcs->disposeProc(fr->descriptorParameters->descriptor);
        fr->descriptorParameters->descriptor = nullptr;
    }
    fr->descriptorParameters->recordInfo = plugInDialogNone;
}

static bool WriteFilterDescString(FilterRecord* fr, DescriptorKeyID key, const std::string& val, int16 recordInfo) {
    if (!fr || !fr->descriptorParameters || !fr->sSPBasic) return false;
    int32 ver = 0;
    const PSActionDescriptorProcs* ad = AcquireDescSuite(fr->sSPBasic, ver);
    if (!ad) return false;

    bool ok = false;
    PIActionDescriptor desc = nullptr;
    if (ad->Make(&desc) == noErr && desc) {
        if (ad->PutString(desc, key, val.c_str()) == noErr) {
            if (fr->descriptorParameters->descriptor && fr->handleProcs && fr->handleProcs->disposeProc) {
                fr->handleProcs->disposeProc(fr->descriptorParameters->descriptor);
                fr->descriptorParameters->descriptor = nullptr;
            }
            if (ad->AsHandle(desc, &fr->descriptorParameters->descriptor) == noErr) {
                fr->descriptorParameters->recordInfo = recordInfo;
                ok = true;
            }
        }
        ad->Free(desc);
    }
    fr->sSPBasic->ReleaseSuite(kPSActionDescriptorSuite, ver);
    return ok;
}

// ------------------------------------------------------------------ 瓦片精准写回（8/16-bit）

static bool WriteResultTiles(
    FilterRecord* fr,
    const VRect& rect,
    int32 W,
    int32 H,
    int depth,
    const std::vector<uint8_t>& outRgb,
    const std::vector<uint8_t>& changedMask,
    int16* result
) {
    if (fr->supportsPadding) {
        fr->inputPadding = plugInWantsEdgeReplication;
        fr->outputPadding = plugInDoesNotWantPadding;
        fr->maskPadding = 0;
    }
    if (fr->samplingSupport) {
        fr->inputRate = (int32)1 << 16;
        fr->maskRate = (int32)1 << 16;
    }

    int32 outTileW = (fr->outTileWidth > 0) ? (int32)fr->outTileWidth : 256;
    int32 outTileH = (fr->outTileHeight > 0) ? (int32)fr->outTileHeight : 256;
    outTileW = std::clamp<int32>(outTileW, 64, 512);
    outTileH = std::clamp<int32>(outTileH, 64, 512);
    VRect emptyRect = MakeVRect(0, 0, 0, 0);

    for (int32 y0 = 0; y0 < H; y0 += outTileH) {
        const int32 y1 = std::min<int32>(H, y0 + outTileH);
        for (int32 x0 = 0; x0 < W; x0 += outTileW) {
            const int32 x1 = std::min<int32>(W, x0 + outTileW);
            VRect tile = MakeVRect(rect.top + y0, rect.left + x0, rect.top + y1, rect.left + x1);

            for (int16 plane = 0; plane < 3; ++plane) {
                SetInRect32(fr, tile);
                fr->inLoPlane = plane;
                fr->inHiPlane = plane;
                SetMaskRect32(fr, emptyRect);
                SetOutRect32(fr, tile);
                fr->outLoPlane = plane;
                fr->outHiPlane = plane;

                *result = fr->advanceState();
                if (*result != noErr) {
                    PluginLog("WRITE advanceState failed: err=%d plane=%d", (int)*result, (int)plane);
                    ClearRects(fr);
                    return false;
                }
                if (!fr->inData || !fr->outData) {
                    PluginLog("WRITE inData=%p outData=%p", fr->inData, fr->outData);
                    ClearRects(fr);
                    *result = filterBadParameters;
                    return false;
                }

                const int32 rows = y1 - y0;
                const int32 cols = x1 - x0;
                for (int32 dy = 0; dy < rows; ++dy) {
                    const size_t rowBase = (size_t)(y0 + dy) * (size_t)W + (size_t)x0;
                    if (depth == 8) {
                        const uint8_t* src = reinterpret_cast<const uint8_t*>(fr->inData) + (size_t)dy * (size_t)fr->inRowBytes;
                        uint8_t* dst = reinterpret_cast<uint8_t*>(fr->outData) + (size_t)dy * (size_t)fr->outRowBytes;
                        for (int32 dx = 0; dx < cols; ++dx) {
                            const size_t idx = rowBase + (size_t)dx;
                            dst[dx] = changedMask[idx] ? outRgb[idx * 3 + (size_t)plane] : src[dx];
                        }
                    } else {
                        const uint16_t* src = reinterpret_cast<const uint16_t*>(
                            reinterpret_cast<const uint8_t*>(fr->inData) + (size_t)dy * (size_t)fr->inRowBytes
                        );
                        uint16_t* dst = reinterpret_cast<uint16_t*>(
                            reinterpret_cast<uint8_t*>(fr->outData) + (size_t)dy * (size_t)fr->outRowBytes
                        );
                        for (int32 dx = 0; dx < cols; ++dx) {
                            const size_t idx = rowBase + (size_t)dx;
                            if (changedMask[idx]) {
                                uint32_t v8 = outRgb[idx * 3 + (size_t)plane];
                                dst[dx] = (uint16_t)((v8 * 32768u + 127u) / 255u);
                            } else {
                                dst[dx] = src[dx];
                            }
                        }
                    }
                }
            }
        }
    }

    ClearRects(fr);
    return true;
}

// ------------------------------------------------------------------ 滤镜生命周期

static void DoAbout(AboutRecord* ar) {
    HWND parent = nullptr;
    if (ar && ar->platformData) {
        parent = reinterpret_cast<HWND>(reinterpret_cast<PlatformData*>(ar->platformData)->hwnd);
    }
    MessageBoxW(
        parent,
        L"CleanPlate v0.04 — 本地 AI 去杂物滤镜\n\n"
        L"支持 SAM 2.1 AI 点选 · LaMa 极速 · PowerPaint-V1 混合/纯扩散精修\n"
        L"默认输出到新建非破坏性图层，选区外 100% 原始像素直通（支持 8/16 位 RGB）。",
        L"关于 CleanPlate",
        MB_OK | MB_ICONINFORMATION
    );
}

static void DoParameters(FilterRecord* fr) {
    EnsureParamsHandle(fr);
}

static void DoPrepare(FilterRecord* fr) {
    EnsureParamsHandle(fr);
    fr->bufferSpace = 0;
    fr->bufferSpace64 = 0;
}

static void DoStart(FilterRecord* fr, int16* result) {
    EnsureParamsHandle(fr);
    HWND parentHwnd = GetPsParentHwnd(fr);

    const VPoint imgSz = GetImageSize32(fr);
    const VRect rect = GetFilterRect32(fr);
    const int32 W = rect.right - rect.left;
    const int32 H = rect.bottom - rect.top;

    if (fr->imageMode != plugInModeRGBColor && fr->imageMode != plugInModeRGB48) {
        PluginLog("abort: unsupported imageMode=%d", (int)fr->imageMode);
        *result = filterBadMode;
        return;
    }
    const int depth = (fr->depth == 16) ? 16 : 8;
    if (fr->depth != 8 && fr->depth != 16) {
        ShowErrorBox(parentHwnd, "CleanPlate 当前仅支持 8 位 / 16 位 RGB 图层（请先转换色彩模式）。");
        *result = userCanceledErr;
        return;
    }
    if (fr->planes < 3 || !fr->advanceState) {
        PluginLog("abort: planes=%d advanceState=%p", (int)fr->planes, reinterpret_cast<void*>(fr->advanceState));
        *result = filterBadParameters;
        return;
    }
    if (W < 16 || H < 16) {
        ShowErrorBox(parentHwnd, "当前图层/选区尺寸太小（需至少 16×16 像素）。");
        *result = userCanceledErr;
        return;
    }

    // ── 分支 B：静默写回模式（由 CleanPlateLayer.8li 在新建 "CleanPlate" 图层后调用）──
    std::string applyDirUtf8 = ReadFilterDescString(fr, cleanplate::kKeyApplyDir);
    if (!applyDirUtf8.empty()) {
        fs::path applyDir = fs::path(cleanplate::Utf8ToWide(applyDirUtf8));
        std::error_code ec;
        if (fs::exists(applyDir / L"apply_meta.bin", ec) && fs::exists(applyDir / L"out_rgb.bin", ec)) {
            PluginLog("DoStart SILENT APPLY: dir=%s rect=%dx%d depth=%d", applyDirUtf8.c_str(), (int)W, (int)H, depth);
            struct DirGuard {
                fs::path p;
                ~DirGuard() {
                    std::error_code e;
                    fs::remove_all(p, e);
                }
            } applyCleanup{applyDir};

            std::vector<uint8_t> metaBytes;
            cleanplate::ApplyLayerMeta meta{};
            if (!ReadBytes(applyDir / L"apply_meta.bin", metaBytes, sizeof(meta))) {
                PluginLog("SILENT APPLY failed: cannot read apply_meta.bin");
                ClearFilterDesc(fr);
                *result = userCanceledErr;
                return;
            }
            memcpy(&meta, metaBytes.data(), sizeof(meta));
            if (meta.magic != cleanplate::kApplyMetaMagic || meta.width != W || meta.height != H || meta.depth != depth) {
                PluginLog("SILENT APPLY mismatch: meta=(%d,%d,%d) vs cur=(%d,%d,%d)",
                          meta.width, meta.height, meta.depth, (int)W, (int)H, depth);
                ClearFilterDesc(fr);
                *result = userCanceledErr;
                return;
            }

            const size_t npix = (size_t)W * (size_t)H;
            std::vector<uint8_t> outRgb;
            std::vector<uint8_t> changedMask;
            if (!ReadBytes(applyDir / L"out_rgb.bin", outRgb, npix * 3) ||
                !ReadBytes(applyDir / L"changed_mask.bin", changedMask, npix)) {
                PluginLog("SILENT APPLY failed: cannot read out_rgb/changed_mask");
                ClearFilterDesc(fr);
                *result = userCanceledErr;
                return;
            }

            if (!WriteResultTiles(fr, rect, W, H, depth, outRgb, changedMask, result)) {
                ClearFilterDesc(fr);
                return;
            }
            ClearFilterDesc(fr);
            *result = noErr;
            PluginLog("SILENT APPLY OK: wrote %dx%d to new CleanPlate layer", (int)W, (int)H);
            return;
        }
        // 目录已过期（如用户后续触发「重复上次滤镜」），清除旧参数并进入正常交互流程
        ClearFilterDesc(fr);
    }

    // ── 分支 A：正常交互模式 ──
    HMODULE hLayerHelper = GetModuleHandleW(L"CleanPlateLayer.8li");
    const bool newLayerReady = (hLayerHelper != nullptr);

    PluginLog(
        "DoStart: mode=%d depth=%d planes=%d inLayer=%d outLayer=%d case=%d haveMask=%d "
        "bigDoc=%d img=(%d,%d) rect=(t=%d,l=%d,b=%d,r=%d -> %dx%d) tile=(%d,%d)/(%d,%d) "
        "newLayerHelper=%d",
        (int)fr->imageMode, (int)fr->depth, (int)fr->planes,
        (int)fr->inLayerPlanes, (int)fr->outLayerPlanes,
        (int)fr->filterCase, (int)fr->haveMask,
        fr->bigDocumentData ? 1 : 0,
        (int)imgSz.h, (int)imgSz.v,
        (int)rect.top, (int)rect.left, (int)rect.bottom, (int)rect.right, (int)W, (int)H,
        (int)fr->inTileWidth, (int)fr->inTileHeight,
        (int)fr->outTileWidth, (int)fr->outTileHeight,
        newLayerReady ? 1 : 0
    );

    const size_t npix = (size_t)W * (size_t)H;
    std::vector<uint8_t> rgb8;
    std::vector<uint8_t> initMask;
    try {
        rgb8.resize(npix * 3);
        if (fr->haveMask) initMask.assign(npix, 0);
    } catch (...) {
        PluginLog("abort: OOM allocating %zu bytes", npix * 3);
        *result = memFullErr;
        return;
    }

    // 1) 按宿主推荐瓦片大小从 Photoshop 读取 RGB 三通道 + 可选选区
    const bool wantInitMask = fr->haveMask && (
        fr->filterCase == filterCaseFlatImageWithSelection ||
        fr->filterCase == filterCaseEditableTransparencyWithSelection ||
        fr->filterCase == filterCaseProtectedTransparencyWithSelection ||
        fr->filterCase == 0
    );

    int32 tileW = (fr->inTileWidth > 0) ? (int32)fr->inTileWidth : 256;
    int32 tileH = (fr->inTileHeight > 0) ? (int32)fr->inTileHeight : 256;
    tileW = std::clamp<int32>(tileW, 64, 512);
    tileH = std::clamp<int32>(tileH, 64, 512);

    if (fr->supportsPadding) {
        fr->inputPadding = plugInWantsEdgeReplication;
        fr->outputPadding = plugInDoesNotWantPadding;
        fr->maskPadding = 0;
    }
    if (fr->samplingSupport) {
        fr->inputRate = (int32)1 << 16;
        fr->maskRate = (int32)1 << 16;
    }

    VRect emptyRect = MakeVRect(0, 0, 0, 0);
    SetOutRect32(fr, emptyRect);
    fr->outLoPlane = 0;
    fr->outHiPlane = 0;

    size_t selectedCount = 0;
    for (int32 y0 = 0; y0 < H; y0 += tileH) {
        const int32 y1 = std::min<int32>(H, y0 + tileH);
        for (int32 x0 = 0; x0 < W; x0 += tileW) {
            const int32 x1 = std::min<int32>(W, x0 + tileW);
            VRect tile = MakeVRect(rect.top + y0, rect.left + x0, rect.top + y1, rect.left + x1);

            for (int16 plane = 0; plane < 3; ++plane) {
                SetInRect32(fr, tile);
                fr->inLoPlane = plane;
                fr->inHiPlane = plane;
                SetOutRect32(fr, emptyRect);
                fr->outLoPlane = 0;
                fr->outHiPlane = 0;
                if (wantInitMask && plane == 0) {
                    SetMaskRect32(fr, tile);
                } else {
                    SetMaskRect32(fr, emptyRect);
                }

                *result = fr->advanceState();
                if (*result != noErr) {
                    PluginLog(
                        "READ advanceState failed: err=%d plane=%d tile=(t=%d,l=%d,b=%d,r=%d)",
                        (int)*result, (int)plane,
                        (int)tile.top, (int)tile.left, (int)tile.bottom, (int)tile.right
                    );
                    ClearRects(fr);
                    return;
                }
                if (!fr->inData) {
                    PluginLog("READ inData NULL at plane=%d tile=(%d,%d,%d,%d)",
                              (int)plane, (int)tile.top, (int)tile.left, (int)tile.bottom, (int)tile.right);
                    ClearRects(fr);
                    *result = filterBadParameters;
                    return;
                }

                const int32 rows = y1 - y0;
                const int32 cols = x1 - x0;
                for (int32 dy = 0; dy < rows; ++dy) {
                    const size_t rowBase = (size_t)(y0 + dy) * (size_t)W + (size_t)x0;
                    if (depth == 8) {
                        const uint8_t* src = reinterpret_cast<const uint8_t*>(fr->inData) + (size_t)dy * (size_t)fr->inRowBytes;
                        for (int32 dx = 0; dx < cols; ++dx) {
                            rgb8[(rowBase + (size_t)dx) * 3 + (size_t)plane] = src[dx];
                        }
                    } else {
                        // Photoshop 内部 16 位像素范围为 0..32768（非 65535）
                        const uint16_t* src = reinterpret_cast<const uint16_t*>(
                            reinterpret_cast<const uint8_t*>(fr->inData) + (size_t)dy * (size_t)fr->inRowBytes
                        );
                        for (int32 dx = 0; dx < cols; ++dx) {
                            uint32_t v = src[dx];
                            if (v > 32768u) v = 32768u;
                            rgb8[(rowBase + (size_t)dx) * 3 + (size_t)plane] = (uint8_t)((v * 255u + 16384u) / 32768u);
                        }
                    }

                    if (wantInitMask && plane == 0 && fr->maskData) {
                        const uint8_t* msrc = reinterpret_cast<const uint8_t*>(fr->maskData) + (size_t)dy * (size_t)fr->maskRowBytes;
                        for (int32 dx = 0; dx < cols; ++dx) {
                            uint8_t mv = msrc[dx];
                            initMask[rowBase + (size_t)dx] = mv;
                            if (mv > 8) selectedCount++;
                        }
                    }
                }
            }
        }
    }
    ClearRects(fr);
    const bool hasAnySelection = wantInitMask && selectedCount > 0 && selectedCount < (npix * 98 / 100);
    PluginLog("READ OK: %dx%d depth=%d selectedCount=%zu hasInitSel=%d",
              (int)W, (int)H, depth, selectedCount, hasAnySelection ? 1 : 0);

    // 2) 建立临时目录并写出原始像素 / 选区 / ICC 色彩配置
    const std::string jobId = MakeJobId();
    wchar_t tmpRoot[MAX_PATH] = {};
    GetTempPathW(MAX_PATH, tmpRoot);
    fs::path jobDir = fs::path(tmpRoot) / L"CleanPlatePS" / cleanplate::Utf8ToWide(jobId);
    std::error_code ec;
    fs::create_directories(jobDir, ec);

    struct DirGuard {
        fs::path p;
        bool release = false;
        ~DirGuard() {
            if (release) return;
            std::error_code e;
            fs::remove_all(p, e);
        }
    } cleanup{jobDir, false};

    fs::path inRgbPath = jobDir / L"in_rgb.bin";
    fs::path inMaskPath = jobDir / L"in_mask.bin";
    fs::path inIccPath = jobDir / L"in_icc.icc";
    fs::path outRgbPath = jobDir / L"out_rgb.bin";
    fs::path outMaskPath = jobDir / L"changed_mask.bin";
    fs::path commitMetaPath = jobDir / L"commit_meta.json";

    if (!WriteBytes(inRgbPath, rgb8.data(), rgb8.size())) {
        ShowErrorBox(parentHwnd, "写入临时图层数据失败（请检查系统临时目录磁盘空间）。");
        *result = userCanceledErr;
        return;
    }

    std::wstring maskArg;
    if (hasAnySelection && WriteBytes(inMaskPath, initMask.data(), initMask.size())) {
        maskArg = inMaskPath.wstring();
    }
    initMask.clear();
    initMask.shrink_to_fit();

    std::wstring iccArg;
    if (fr->canUseICCProfiles && fr->iCCprofileData && fr->iCCprofileSize >= 128 && fr->handleProcs && fr->handleProcs->lockProc) {
        Ptr pIcc = fr->handleProcs->lockProc(fr->iCCprofileData, FALSE);
        if (pIcc) {
            if (WriteBytes(inIccPath, pIcc, (size_t)fr->iCCprofileSize)) {
                iccArg = inIccPath.wstring();
            }
            fr->handleProcs->unlockProc(fr->iCCprofileData);
        }
    }

    rgb8.clear();
    rgb8.shrink_to_fit();

    // 3) 确保本地 CleanPlate 后端在线（未启动时自动静默拉起）
    std::string err;
    if (!cleanplate::EnsureBackendRunning(gDllModule, parentHwnd, err)) {
        PluginLog("EnsureBackendRunning failed: %s", err.c_str());
        ShowErrorBox(parentHwnd, err);
        *result = userCanceledErr;
        return;
    }

    // 4) 通知后端载入本次 PS 图层任务
    cleanplate::PsOpenRequest req;
    req.jobId = jobId;
    req.width = W;
    req.height = H;
    req.depth = depth;
    req.rgbPath = inRgbPath.wstring();
    req.maskPath = maskArg;
    req.iccPath = iccArg;
    req.outRgbPath = outRgbPath.wstring();
    req.changedMaskPath = outMaskPath.wstring();
    req.docNameUtf8 = "Photoshop 图层";
    req.newLayerReady = newLayerReady;

    cleanplate::PsOpenResponse resp = cleanplate::OpenPsJob(req);
    if (!resp.ok) {
        PluginLog("OpenPsJob failed: %s", resp.error.c_str());
        ShowErrorBox(parentHwnd, resp.error);
        *result = userCanceledErr;
        return;
    }
    PluginLog("OpenPsJob OK: jobId=%s url=%s newLayerReady=%d",
              resp.jobId.c_str(), resp.uiUrl.c_str(), newLayerReady ? 1 : 0);

    // 5) 弹出原生暗色 Edge WebView2 模态工作台
    std::string uiErr;
    cleanplate::ModalOutcome outcome = cleanplate::RunWebViewModal(
        gDllModule,
        parentHwnd,
        L"CleanPlate · 去杂物",
        cleanplate::Utf8ToWide(resp.uiUrl),
        uiErr
    );
    PluginLog("Modal finished: outcome=%d err=%s", (int)outcome, uiErr.c_str());

    if (outcome == cleanplate::ModalOutcome::Error) {
        cleanplate::CancelPsJob(resp.jobId);
        ShowErrorBox(parentHwnd, uiErr.empty() ? "CleanPlate 窗口异常关闭" : uiErr);
        *result = userCanceledErr;
        return;
    }

    if (outcome != cleanplate::ModalOutcome::Apply) {
        cleanplate::CancelPsJob(resp.jobId);
        *result = userCanceledErr;
        return;
    }

    // 读取提交元数据（输出目标：新建图层 / 覆盖当前图层）
    std::string outputMode = "new_layer";
    int64_t changedPixels = -1;
    ReadCommitMeta(commitMetaPath, outputMode, changedPixels);
    PluginLog("Commit meta: outputMode=%s changedPixels=%lld newLayerReady=%d",
              outputMode.c_str(), (long long)changedPixels, newLayerReady ? 1 : 0);

    if (changedPixels == 0) {
        ClearRects(fr);
        ClearFilterDesc(fr);
        *result = userCanceledErr;
        return;
    }

    // 6A) 新建图层模式：把结果交给 CleanPlateLayer.8li 在新图层写入（原图层 100% 不动！）
    if (outputMode == "new_layer" && hLayerHelper != nullptr) {
        // 先删掉原始大输入文件，只留写回需要的 out_rgb / changed_mask / apply_meta
        fs::remove(inRgbPath, ec);
        fs::remove(inMaskPath, ec);
        fs::remove(inIccPath, ec);

        cleanplate::ApplyLayerMeta meta{};
        meta.magic  = cleanplate::kApplyMetaMagic;
        meta.width  = W;
        meta.height = H;
        meta.depth  = depth;
        meta.top    = rect.top;
        meta.left   = rect.left;
        meta.bottom = rect.bottom;
        meta.right  = rect.right;

        if (WriteBytes(jobDir / L"apply_meta.bin", &meta, sizeof(meta))) {
            std::string dirUtf8 = cleanplate::WideToUtf8(jobDir.wstring());

            // 方案 1（最优）：直接让 CleanPlateLayer.8li 通过 PostCommand 排入主循环，
            // 交互滤镜返回 userCanceledErr，历史面板零冗余步骤！
            auto postFn = reinterpret_cast<cleanplate::PostApplyFn>(
                GetProcAddress(hLayerHelper, "CleanPlateLayer_PostApply")
            );
            if (postFn && postFn(dirUtf8.c_str()) != 0) {
                cleanup.release = true;
                ClearRects(fr);
                ClearFilterDesc(fr);
                *result = userCanceledErr;
                PluginLog("Handoff via PostCommand OK -> new layer scheduled cleanly");
                return;
            }

            // 方案 2（自动降级）：通过 Filter 输出描述符 + AddNotify 触发新建图层
            if (WriteFilterDescString(fr, cleanplate::kKeyPendingDir, dirUtf8, plugInDialogOptional)) {
                cleanup.release = true;
                ClearRects(fr);
                *result = noErr;
                PluginLog("Handoff via AddNotify fallback OK -> waiting for Layer8li");
                return;
            }
            PluginLog("New-layer handoff unavailable, falling back to in-place write");
        }
    }

    // 6B) 覆盖当前图层模式（或新建图层助手尚未加载时的无损回退）
    std::vector<uint8_t> outRgb;
    std::vector<uint8_t> changedMask;
    if (!ReadBytes(outRgbPath, outRgb, npix * 3) || !ReadBytes(outMaskPath, changedMask, npix)) {
        ShowErrorBox(parentHwnd, "读取 CleanPlate 修复结果失败。");
        *result = userCanceledErr;
        return;
    }

    if (!WriteResultTiles(fr, rect, W, H, depth, outRgb, changedMask, result)) {
        ClearFilterDesc(fr);
        return;
    }

    ClearFilterDesc(fr);
    *result = noErr;
    PluginLog("WRITE OK: applied cleanly to current layer");
}

extern "C" __declspec(dllexport) void PluginMain(
    const int16 selector,
    FilterRecordPtr filterRecord,
    intptr_t* /*data*/,
    int16* result
) {
    if (!result) return;
    *result = noErr;

    try {
        PluginLog("PluginMain selector=%d fr=%p", (int)selector, reinterpret_cast<void*>(filterRecord));
        if (selector == filterSelectorAbout) {
            DoAbout(reinterpret_cast<AboutRecord*>(filterRecord));
            return;
        }
        if (!filterRecord) {
            *result = filterBadParameters;
            return;
        }
        if (filterRecord->bigDocumentData) {
            filterRecord->bigDocumentData->PluginUsing32BitCoordinates = true;
        }

        switch (selector) {
            case filterSelectorParameters:
                DoParameters(filterRecord);
                break;
            case filterSelectorPrepare:
                DoPrepare(filterRecord);
                break;
            case filterSelectorStart:
                DoStart(filterRecord, result);
                break;
            case filterSelectorContinue:
                ClearRects(filterRecord);
                break;
            case filterSelectorFinish:
                break;
            default:
                break;
        }
        PluginLog("PluginMain selector=%d exit result=%d", (int)selector, (int)*result);
    } catch (...) {
        PluginLog("PluginMain selector=%d EXCEPTION", (int)selector);
        *result = -1;
    }
}
