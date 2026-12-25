// CleanPlate Photoshop Filter Plug-in (.8bf)
// 薄桥接层：把当前 PS 图层（8/16-bit RGB + 可选选区 + ICC）交给本地 CleanPlate 引擎，
// 通过原生 Edge WebView2 模态窗交互去杂物，再将修复区 bit 级精准写回 PS 图层。

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <objbase.h>

#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <string>
#include <vector>

#include "PIFilter.h"
#include "PIGeneral.h"
#include "PIAbout.h"
#include "PITypes.h"

#include "BackendClient.h"
#include "WebViewModal.h"

namespace fs = std::filesystem;

static HMODULE gDllModule = nullptr;

BOOL APIENTRY DllMain(HMODULE hModule, DWORD reason, LPVOID) {
    if (reason == DLL_PROCESS_ATTACH) {
        gDllModule = hModule;
        DisableThreadLibraryCalls(hModule);
    }
    return TRUE;
}

// ------------------------------------------------------------------ 32位坐标辅助

static VRect GetFilterRect32(FilterRecord* fr) {
    if (fr->bigDocumentData && fr->bigDocumentData->PluginUsing32BitCoordinates) {
        return fr->bigDocumentData->filterRect32;
    }
    VRect r{fr->filterRect.top, fr->filterRect.left, fr->filterRect.bottom, fr->filterRect.right};
    return r;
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
    VRect z{0, 0, 0, 0};
    SetInRect32(fr, z);
    SetOutRect32(fr, z);
    SetMaskRect32(fr, z);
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
        L"照片全程不出本机，选区外 100% 原始像素直通（支持 8/16 位 RGB）。",
        L"关于 CleanPlate",
        MB_OK | MB_ICONINFORMATION
    );
}

static void DoPrepare(FilterRecord* fr) {
    fr->bufferSpace = 0;
    fr->bufferSpace64 = 0;
}

static void DoStart(FilterRecord* fr, int16* result) {
    HWND parentHwnd = GetPsParentHwnd(fr);

    if (fr->imageMode != plugInModeRGBColor && fr->imageMode != plugInModeRGB48) {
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
        *result = filterBadParameters;
        return;
    }

    const VRect rect = GetFilterRect32(fr);
    const int32 W = rect.right - rect.left;
    const int32 H = rect.bottom - rect.top;
    if (W < 16 || H < 16) {
        ShowErrorBox(parentHwnd, "当前图层/选区尺寸太小（需至少 16×16 像素）。");
        *result = userCanceledErr;
        return;
    }

    const size_t npix = (size_t)W * (size_t)H;
    std::vector<uint8_t> rgb8;
    std::vector<uint8_t> initMask;
    try {
        rgb8.resize(npix * 3);
        if (fr->haveMask) initMask.assign(npix, 0);
    } catch (...) {
        *result = memFullErr;
        return;
    }

    // 1) 按水平条带从 Photoshop 读取 RGB 三通道（以及可选的 PS 选区 maskData）
    // 注意：在 ProtectedTransparencyNoSelection (Case 6) 下，PS 可能借 maskData 传递图层透明度而非用户选区，
    // 所以仅在真正的“带选区” filterCase 下读取初始选区。
    const bool wantInitMask = fr->haveMask && (
        fr->filterCase == filterCaseFlatImageWithSelection ||
        fr->filterCase == filterCaseEditableTransparencyWithSelection ||
        fr->filterCase == filterCaseProtectedTransparencyWithSelection ||
        fr->filterCase == 0
    );

    const int32 kStrip = 256;
    fr->inputRate = (int32)1 << 16;
    fr->maskRate = (int32)1 << 16;
    VRect emptyRect{0, 0, 0, 0};
    SetOutRect32(fr, emptyRect);

    size_t selectedCount = 0;
    for (int32 y0 = 0; y0 < H; y0 += kStrip) {
        const int32 y1 = std::min<int32>(H, y0 + kStrip);
        VRect strip{rect.top + y0, rect.left, rect.top + y1, rect.right};

        for (int16 plane = 0; plane < 3; ++plane) {
            SetInRect32(fr, strip);
            fr->inLoPlane = plane;
            fr->inHiPlane = plane;
            if (wantInitMask && plane == 0) {
                SetMaskRect32(fr, strip);
            } else {
                SetMaskRect32(fr, emptyRect);
            }

            *result = fr->advanceState();
            if (*result != noErr) {
                ClearRects(fr);
                return;
            }
            if (!fr->inData) {
                ClearRects(fr);
                *result = filterBadParameters;
                return;
            }

            const int32 rows = y1 - y0;
            for (int32 dy = 0; dy < rows; ++dy) {
                const size_t rowIdx = (size_t)(y0 + dy) * (size_t)W;
                if (depth == 8) {
                    const uint8_t* src = reinterpret_cast<const uint8_t*>(fr->inData) + (size_t)dy * (size_t)fr->inRowBytes;
                    for (int32 x = 0; x < W; ++x) {
                        rgb8[(rowIdx + (size_t)x) * 3 + (size_t)plane] = src[x];
                    }
                } else {
                    // Photoshop 内部 16 位像素范围为 0..32768（非 65535）
                    const uint16_t* src = reinterpret_cast<const uint16_t*>(
                        reinterpret_cast<const uint8_t*>(fr->inData) + (size_t)dy * (size_t)fr->inRowBytes
                    );
                    for (int32 x = 0; x < W; ++x) {
                        uint32_t v = src[x];
                        if (v > 32768u) v = 32768u;
                        rgb8[(rowIdx + (size_t)x) * 3 + (size_t)plane] = (uint8_t)((v * 255u + 16384u) / 32768u);
                    }
                }

                if (wantInitMask && plane == 0 && fr->maskData) {
                    const uint8_t* msrc = reinterpret_cast<const uint8_t*>(fr->maskData) + (size_t)dy * (size_t)fr->maskRowBytes;
                    for (int32 x = 0; x < W; ++x) {
                        uint8_t mv = msrc[x];
                        initMask[rowIdx + (size_t)x] = mv;
                        if (mv > 8) selectedCount++;
                    }
                }
            }
        }
    }
    ClearRects(fr);
    // 排除 Ctrl+A 全选（>= 98% 画布）误涂满整张照片
    const bool hasAnySelection = wantInitMask && selectedCount > 0 && selectedCount < (npix * 98 / 100);

    // 2) 建立临时目录并写出原始像素 / 选区 / ICC 色彩配置
    const std::string jobId = MakeJobId();
    wchar_t tmpRoot[MAX_PATH] = {};
    GetTempPathW(MAX_PATH, tmpRoot);
    fs::path jobDir = fs::path(tmpRoot) / L"CleanPlatePS" / cleanplate::Utf8ToWide(jobId);
    std::error_code ec;
    fs::create_directories(jobDir, ec);

    struct DirGuard {
        fs::path p;
        ~DirGuard() {
            std::error_code e;
            fs::remove_all(p, e);
        }
    } cleanup{jobDir};

    fs::path inRgbPath = jobDir / L"in_rgb.bin";
    fs::path inMaskPath = jobDir / L"in_mask.bin";
    fs::path inIccPath = jobDir / L"in_icc.icc";
    fs::path outRgbPath = jobDir / L"out_rgb.bin";
    fs::path outMaskPath = jobDir / L"changed_mask.bin";

    if (!WriteBytes(inRgbPath, rgb8.data(), rgb8.size())) {
        ShowErrorBox(parentHwnd, "写入临时图层数据失败（请检查系统临时目录磁盘空间）。");
        *result = userCanceledErr;
        return;
    }

    // 释放读入缓冲区前，先准备 mask & ICC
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

    // 释放输入副本以降低 PS 进程峰值内存
    rgb8.clear();
    rgb8.shrink_to_fit();

    // 3) 确保本地 CleanPlate 后端在线（未启动时自动静默拉起）
    std::string err;
    if (!cleanplate::EnsureBackendRunning(gDllModule, parentHwnd, err)) {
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

    cleanplate::PsOpenResponse resp = cleanplate::OpenPsJob(req);
    if (!resp.ok) {
        ShowErrorBox(parentHwnd, resp.error);
        *result = userCanceledErr;
        return;
    }

    // 5) 弹出原生暗色 Edge WebView2 模态工作台（像 Nik / Imagenomic 一样阻塞至应用或取消）
    std::string uiErr;
    cleanplate::ModalOutcome outcome = cleanplate::RunWebViewModal(
        gDllModule,
        parentHwnd,
        L"CleanPlate · 去杂物",
        cleanplate::Utf8ToWide(resp.uiUrl),
        uiErr
    );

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

    // 6) 读回修复结果与精确改动掩膜，写回 Photoshop（仅改 changed_mask > 0 的像素！）
    std::vector<uint8_t> outRgb;
    std::vector<uint8_t> changedMask;
    if (!ReadBytes(outRgbPath, outRgb, npix * 3) || !ReadBytes(outMaskPath, changedMask, npix)) {
        ShowErrorBox(parentHwnd, "读取 CleanPlate 修复结果失败。");
        *result = userCanceledErr;
        return;
    }

    // 同时请求 inRect 与 outRect，未改动像素显式直通原 src（含 16 位原始精度 0..32768），
    // 不依赖宿主预拷贝，确保选区外 100% bit 级不变！
    for (int32 y0 = 0; y0 < H; y0 += kStrip) {
        const int32 y1 = std::min<int32>(H, y0 + kStrip);
        VRect strip{rect.top + y0, rect.left, rect.top + y1, rect.right};

        for (int16 plane = 0; plane < 3; ++plane) {
            SetInRect32(fr, strip);
            fr->inLoPlane = plane;
            fr->inHiPlane = plane;
            SetMaskRect32(fr, emptyRect);
            SetOutRect32(fr, strip);
            fr->outLoPlane = plane;
            fr->outHiPlane = plane;

            *result = fr->advanceState();
            if (*result != noErr) {
                ClearRects(fr);
                return;
            }
            if (!fr->inData || !fr->outData) {
                ClearRects(fr);
                *result = filterBadParameters;
                return;
            }

            const int32 rows = y1 - y0;
            for (int32 dy = 0; dy < rows; ++dy) {
                const size_t rowIdx = (size_t)(y0 + dy) * (size_t)W;
                if (depth == 8) {
                    const uint8_t* src = reinterpret_cast<const uint8_t*>(fr->inData) + (size_t)dy * (size_t)fr->inRowBytes;
                    uint8_t* dst = reinterpret_cast<uint8_t*>(fr->outData) + (size_t)dy * (size_t)fr->outRowBytes;
                    for (int32 x = 0; x < W; ++x) {
                        const size_t idx = rowIdx + (size_t)x;
                        dst[x] = changedMask[idx] ? outRgb[idx * 3 + (size_t)plane] : src[x];
                    }
                } else {
                    const uint16_t* src = reinterpret_cast<const uint16_t*>(
                        reinterpret_cast<const uint8_t*>(fr->inData) + (size_t)dy * (size_t)fr->inRowBytes
                    );
                    uint16_t* dst = reinterpret_cast<uint16_t*>(
                        reinterpret_cast<uint8_t*>(fr->outData) + (size_t)dy * (size_t)fr->outRowBytes
                    );
                    for (int32 x = 0; x < W; ++x) {
                        const size_t idx = rowIdx + (size_t)x;
                        if (changedMask[idx]) {
                            uint32_t v8 = outRgb[idx * 3 + (size_t)plane];
                            dst[x] = (uint16_t)((v8 * 32768u + 127u) / 255u);
                        } else {
                            dst[x] = src[x];
                        }
                    }
                }
            }
        }
    }

    ClearRects(fr);
    *result = noErr;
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
    } catch (...) {
        *result = -1;
    }
}
