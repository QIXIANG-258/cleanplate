#pragma once

#include <windows.h>
#include <cstdint>
#include <string>

namespace cleanplate {

constexpr wchar_t kBackendHost[] = L"127.0.0.1";
constexpr uint16_t kBackendPort = 8240;

struct PsOpenRequest {
    std::string jobId;
    int width = 0;
    int height = 0;
    int depth = 8;
    std::wstring rgbPath;
    std::wstring maskPath;
    std::wstring iccPath;
    std::wstring outRgbPath;
    std::wstring changedMaskPath;
    std::string docNameUtf8;
    bool newLayerReady = false;
};

struct PsOpenResponse {
    bool ok = false;
    std::string jobId;
    std::string uiUrl;
    std::string error;
};

std::string WideToUtf8(const std::wstring& ws);
std::wstring Utf8ToWide(const std::string& s);

// 探测本地 CleanPlate 服务是否在线（纯 127.0.0.1 直连，绕过系统代理）
bool IsBackendAlive(int timeoutMs = 800);

// 查找 CleanPlate 项目根目录（先查插件同级 cleanplate_dir.txt，再查注册表 HKCU\Software\CleanPlate\InstallDir）
std::wstring FindInstallDir(HMODULE hMod);

// 若服务未运行，静默启动 .venv\Scripts\python.exe start.py serve 并等待就绪
bool EnsureBackendRunning(HMODULE hMod, HWND parentHwnd, std::string& outError);

// 通知后端载入当前 PS 图层任务
PsOpenResponse OpenPsJob(const PsOpenRequest& req);

// 取消 PS 任务并触发后端释放显存
void CancelPsJob(const std::string& jobId);

// 查询任务当前状态（"editing" | "applied" | "cancelled" | ""）
std::string GetPsJobStatus(const std::string& jobId);

} // namespace cleanplate
