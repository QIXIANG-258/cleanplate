#include "BackendClient.h"

#include <winhttp.h>
#include <dwmapi.h>
#include <fstream>
#include <sstream>
#include <vector>

#pragma comment(lib, "winhttp.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "dwmapi.lib")

namespace cleanplate {

std::string WideToUtf8(const std::wstring& ws) {
    if (ws.empty()) return {};
    int len = WideCharToMultiByte(CP_UTF8, 0, ws.data(), (int)ws.size(), nullptr, 0, nullptr, nullptr);
    if (len <= 0) return {};
    std::string out(len, '\0');
    WideCharToMultiByte(CP_UTF8, 0, ws.data(), (int)ws.size(), out.data(), len, nullptr, nullptr);
    return out;
}

std::wstring Utf8ToWide(const std::string& s) {
    if (s.empty()) return {};
    int len = MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0);
    if (len <= 0) return {};
    std::wstring out(len, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), out.data(), len);
    return out;
}

static std::string JsonEscape(const std::string& s) {
    std::string out;
    out.reserve(s.size() + 16);
    for (unsigned char c : s) {
        switch (c) {
            case '"':  out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\b': out += "\\b"; break;
            case '\f': out += "\\f"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    sprintf_s(buf, "\\u%04x", (unsigned)c);
                    out += buf;
                } else {
                    out.push_back((char)c);
                }
        }
    }
    return out;
}

// 极简 JSON 字符串字段提取（仅解析后端固定格式的顶层字符串字段）
static std::string ExtractJsonString(const std::string& body, const std::string& key) {
    std::string needle = "\"" + key + "\"";
    size_t pos = body.find(needle);
    if (pos == std::string::npos) return {};
    pos = body.find(':', pos + needle.size());
    if (pos == std::string::npos) return {};
    pos = body.find('"', pos + 1);
    if (pos == std::string::npos) return {};
    pos++;
    std::string val;
    while (pos < body.size()) {
        char c = body[pos++];
        if (c == '\\' && pos < body.size()) {
            char n = body[pos++];
            switch (n) {
                case '"':  val.push_back('"'); break;
                case '\\': val.push_back('\\'); break;
                case '/':  val.push_back('/'); break;
                case 'n':  val.push_back('\n'); break;
                case 'r':  val.push_back('\r'); break;
                case 't':  val.push_back('\t'); break;
                default:   val.push_back(n); break;
            }
        } else if (c == '"') {
            break;
        } else {
            val.push_back(c);
        }
    }
    return val;
}

struct HttpResult {
    DWORD status = 0;
    std::string body;
    bool ok = false;
};

static HttpResult HttpRequest(
    const wchar_t* method,
    const std::wstring& path,
    const std::string& jsonBody,
    int timeoutMs = 15000
) {
    HttpResult res;
    // 必须使用 WINHTTP_ACCESS_TYPE_NO_PROXY，避免本机代理软件劫持 127.0.0.1
    HINTERNET hSession = WinHttpOpen(
        L"CleanPlate-PS/0.4",
        WINHTTP_ACCESS_TYPE_NO_PROXY,
        WINHTTP_NO_PROXY_NAME,
        WINHTTP_NO_PROXY_BYPASS,
        0
    );
    if (!hSession) return res;

    WinHttpSetTimeouts(hSession, timeoutMs, timeoutMs, timeoutMs, timeoutMs);

    HINTERNET hConnect = WinHttpConnect(hSession, kBackendHost, kBackendPort, 0);
    if (!hConnect) {
        WinHttpCloseHandle(hSession);
        return res;
    }

    HINTERNET hReq = WinHttpOpenRequest(
        hConnect, method, path.c_str(), nullptr,
        WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, 0
    );
    if (!hReq) {
        WinHttpCloseHandle(hConnect);
        WinHttpCloseHandle(hSession);
        return res;
    }

    const wchar_t* hdr = L"Content-Type: application/json; charset=utf-8\r\n";
    BOOL sent = WinHttpSendRequest(
        hReq,
        jsonBody.empty() ? WINHTTP_NO_ADDITIONAL_HEADERS : hdr,
        jsonBody.empty() ? 0 : (DWORD)-1L,
        jsonBody.empty() ? WINHTTP_NO_REQUEST_DATA : (LPVOID)jsonBody.data(),
        (DWORD)jsonBody.size(),
        (DWORD)jsonBody.size(),
        0
    );

    if (sent && WinHttpReceiveResponse(hReq, nullptr)) {
        DWORD status = 0;
        DWORD sz = sizeof(status);
        WinHttpQueryHeaders(
            hReq,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            WINHTTP_HEADER_NAME_BY_INDEX, &status, &sz, WINHTTP_NO_HEADER_INDEX
        );
        res.status = status;

        DWORD avail = 0;
        while (WinHttpQueryDataAvailable(hReq, &avail) && avail > 0) {
            std::vector<char> buf(avail);
            DWORD read = 0;
            if (!WinHttpReadData(hReq, buf.data(), avail, &read) || read == 0) break;
            res.body.append(buf.data(), read);
        }
        res.ok = (status >= 200 && status < 300);
    }

    WinHttpCloseHandle(hReq);
    WinHttpCloseHandle(hConnect);
    WinHttpCloseHandle(hSession);
    return res;
}

bool IsBackendAlive(int timeoutMs) {
    HttpResult r = HttpRequest(L"GET", L"/api/status", "", timeoutMs);
    return r.ok && r.body.find("\"ok\":true") != std::string::npos;
}

static bool FileExistsW(const std::wstring& p) {
    DWORD a = GetFileAttributesW(p.c_str());
    return a != INVALID_FILE_ATTRIBUTES && !(a & FILE_ATTRIBUTE_DIRECTORY);
}

static std::wstring TrimW(std::wstring s) {
    while (!s.empty() && (s.back() == L'\r' || s.back() == L'\n' || s.back() == L' ' || s.back() == L'\t' || s.back() == L'"'))
        s.pop_back();
    size_t i = 0;
    while (i < s.size() && (s[i] == L' ' || s[i] == L'\t' || s[i] == L'"' || s[i] == 0xFEFF))
        i++;
    return s.substr(i);
}

std::wstring FindInstallDir(HMODULE hMod) {
    // 1. 插件同级目录的 cleanplate_dir.txt（安装脚本自动写入，最可靠）
    wchar_t modPath[MAX_PATH * 2] = {};
    if (GetModuleFileNameW(hMod, modPath, (DWORD)std::size(modPath)) > 0) {
        std::wstring dir(modPath);
        size_t slash = dir.find_last_of(L"\\/");
        if (slash != std::wstring::npos) {
            std::wstring cfg = dir.substr(0, slash + 1) + L"cleanplate_dir.txt";
            std::ifstream ifs(cfg, std::ios::binary);
            if (ifs) {
                std::ostringstream ss;
                ss << ifs.rdbuf();
                std::wstring cand = TrimW(Utf8ToWide(ss.str()));
                if (!cand.empty() && FileExistsW(cand + L"\\start.py")) {
                    return cand;
                }
            }
        }
    }

    // 2. 注册表 HKCU\Software\CleanPlate\InstallDir（每次 start.py serve 自动写入）
    wchar_t regBuf[MAX_PATH * 2] = {};
    DWORD bytes = sizeof(regBuf);
    if (RegGetValueW(
            HKEY_CURRENT_USER, L"Software\\CleanPlate", L"InstallDir",
            RRF_RT_REG_SZ, nullptr, regBuf, &bytes) == ERROR_SUCCESS) {
        std::wstring cand = TrimW(regBuf);
        if (!cand.empty() && FileExistsW(cand + L"\\start.py")) {
            return cand;
        }
    }

    return {};
}

// 简洁的暗色启动等待窗，避免冷启动 Python 时 Photoshop 界面卡死无反馈
static LRESULT CALLBACK SplashWndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_PAINT) {
        PAINTSTRUCT ps;
        HDC hdc = BeginPaint(hwnd, &ps);
        RECT rc;
        GetClientRect(hwnd, &rc);
        HBRUSH bg = CreateSolidBrush(RGB(18, 18, 22));
        FillRect(hdc, &rc, bg);
        DeleteObject(bg);

        SetBkMode(hdc, TRANSPARENT);
        SetTextColor(hdc, RGB(236, 236, 240));
        HFONT f1 = CreateFontW(-17, 0, 0, 0, FW_SEMIBOLD, FALSE, FALSE, FALSE,
            DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY,
            DEFAULT_PITCH | FF_SWISS, L"Microsoft YaHei UI");
        HGDIOBJ old = SelectObject(hdc, f1);
        RECT r1 = rc;
        r1.top += 28;
        DrawTextW(hdc, L"CleanPlate", -1, &r1, DT_CENTER | DT_SINGLELINE);

        HFONT f2 = CreateFontW(-13, 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE,
            DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY,
            DEFAULT_PITCH | FF_SWISS, L"Microsoft YaHei UI");
        SelectObject(hdc, f2);
        SetTextColor(hdc, RGB(155, 155, 168));
        RECT r2 = rc;
        r2.top += 62;
        DrawTextW(hdc, L"正在静默启动本地 AI 引擎（首次约 3~5 秒）…", -1, &r2, DT_CENTER | DT_SINGLELINE);

        SelectObject(hdc, old);
        DeleteObject(f1);
        DeleteObject(f2);
        EndPaint(hwnd, &ps);
        return 0;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

bool EnsureBackendRunning(HMODULE hMod, HWND parentHwnd, std::string& outError) {
    if (IsBackendAlive(700)) return true;

    std::wstring root = FindInstallDir(hMod);
    if (root.empty()) {
        outError = "找不到 CleanPlate 安装目录。请先运行一次 CleanPlate 启动.bat，或在插件同目录放置 cleanplate_dir.txt。";
        return false;
    }

    std::wstring py = root + L"\\.venv\\Scripts\\python.exe";
    std::wstring script = root + L"\\start.py";
    if (!FileExistsW(py) || !FileExistsW(script)) {
        outError = "CleanPlate 虚拟环境不完整（缺少 .venv\\Scripts\\python.exe 或 start.py）。";
        return false;
    }

    std::wstring cmd = L"\"" + py + L"\" -X utf8 \"" + script + L"\" serve";
    std::vector<wchar_t> cmdBuf(cmd.begin(), cmd.end());
    cmdBuf.push_back(L'\0');

    // 给子进程接上可继承的 NUL / 日志文件句柄，并用纯 CREATE_NO_WINDOW（不可与 DETACHED_PROCESS 混用），
    // 防止 Photoshop (GUI 进程) 下 python.exe 的 stdout/stderr 无效导致 uvicorn 静默退出。
    SECURITY_ATTRIBUTES sa{};
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;

    HANDLE hNullIn = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
                                 &sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    wchar_t tmpDir[MAX_PATH] = {};
    GetTempPathW(MAX_PATH, tmpDir);
    std::wstring bootLog = std::wstring(tmpDir) + L"CleanPlatePS_backend.log";
    HANDLE hLogOut = CreateFileW(bootLog.c_str(), GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                                 &sa, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (hLogOut == INVALID_HANDLE_VALUE) {
        hLogOut = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                              &sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    }

    STARTUPINFOW si{};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESHOWWINDOW | STARTF_USESTDHANDLES;
    si.wShowWindow = SW_HIDE;
    si.hStdInput = (hNullIn != INVALID_HANDLE_VALUE) ? hNullIn : nullptr;
    si.hStdOutput = (hLogOut != INVALID_HANDLE_VALUE) ? hLogOut : nullptr;
    si.hStdError = (hLogOut != INVALID_HANDLE_VALUE) ? hLogOut : nullptr;
    PROCESS_INFORMATION pi{};

    BOOL ok = CreateProcessW(
        py.c_str(),
        cmdBuf.data(),
        nullptr, nullptr, TRUE,
        CREATE_NO_WINDOW,
        nullptr,
        root.c_str(),
        &si, &pi
    );
    if (hNullIn != INVALID_HANDLE_VALUE) CloseHandle(hNullIn);
    if (hLogOut != INVALID_HANDLE_VALUE) CloseHandle(hLogOut);

    if (!ok) {
        DWORD errCode = GetLastError();
        outError = "无法自动启动本地 CleanPlate 服务（错误码 " + std::to_string(errCode) + "）。请检查 CleanPlate 目录或手动运行 启动.bat。";
        return false;
    }
    CloseHandle(pi.hThread);

    // 显示暗色启动小窗并轮询直到 127.0.0.1:8240 就绪
    static const wchar_t* kCls = L"CleanPlateSplashWnd";
    WNDCLASSW wc{};
    wc.lpfnWndProc = SplashWndProc;
    wc.hInstance = hMod;
    wc.lpszClassName = kCls;
    wc.hCursor = LoadCursor(nullptr, IDC_WAIT);
    RegisterClassW(&wc);

    int sw = 380, sh = 120;
    RECT prc{};
    if (parentHwnd && GetWindowRect(parentHwnd, &prc)) {
        int px = prc.left + ((prc.right - prc.left) - sw) / 2;
        int py0 = prc.top + ((prc.bottom - prc.top) - sh) / 2;
        prc.left = px; prc.top = py0;
    } else {
        prc.left = (GetSystemMetrics(SM_CXSCREEN) - sw) / 2;
        prc.top = (GetSystemMetrics(SM_CYSCREEN) - sh) / 2;
    }

    HWND hSplash = CreateWindowExW(
        WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
        kCls, L"CleanPlate",
        WS_POPUP | WS_BORDER,
        prc.left, prc.top, sw, sh,
        parentHwnd, nullptr, hMod, nullptr
    );
    if (hSplash) {
        BOOL dark = TRUE;
        DwmSetWindowAttribute(hSplash, 20, &dark, sizeof(dark));
        ShowWindow(hSplash, SW_SHOW);
        UpdateWindow(hSplash);
    }

    ULONGLONG t0 = GetTickCount64();
    bool alive = false;
    bool childExited = false;
    DWORD exitCode = 0;
    while (GetTickCount64() - t0 < 90000) {
        MSG msg;
        while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        if (IsBackendAlive(500)) {
            alive = true;
            break;
        }
        if (WaitForSingleObject(pi.hProcess, 0) == WAIT_OBJECT_0) {
            GetExitCodeProcess(pi.hProcess, &exitCode);
            childExited = true;
            break;
        }
        Sleep(250);
    }

    CloseHandle(pi.hProcess);
    if (hSplash) DestroyWindow(hSplash);

    if (!alive) {
        if (childExited) {
            outError = "本地 CleanPlate 服务启动后异常退出（退出码 " + std::to_string(exitCode)
                     + "）。详情见 %TEMP%\\CleanPlatePS_backend.log。";
        } else {
            outError = "等待本地 CleanPlate 服务启动超时（45 秒）。请检查 %TEMP%\\CleanPlatePS_backend.log 或 iopaint.log。";
        }
        return false;
    }
    return true;
}

PsOpenResponse OpenPsJob(const PsOpenRequest& req) {
    PsOpenResponse out;
    std::ostringstream js;
    js << "{"
       << "\"job_id\":\"" << JsonEscape(req.jobId) << "\","
       << "\"width\":" << req.width << ","
       << "\"height\":" << req.height << ","
       << "\"depth\":" << req.depth << ","
       << "\"rgb_path\":\"" << JsonEscape(WideToUtf8(req.rgbPath)) << "\","
       << "\"out_rgb_path\":\"" << JsonEscape(WideToUtf8(req.outRgbPath)) << "\","
       << "\"changed_mask_path\":\"" << JsonEscape(WideToUtf8(req.changedMaskPath)) << "\","
       << "\"mask_path\":\"" << JsonEscape(WideToUtf8(req.maskPath)) << "\","
       << "\"icc_path\":\"" << JsonEscape(WideToUtf8(req.iccPath)) << "\","
       << "\"doc_name\":\"" << JsonEscape(req.docNameUtf8) << "\","
       << "\"new_layer_ready\":" << (req.newLayerReady ? "true" : "false")
       << "}";

    HttpResult r = HttpRequest(L"POST", L"/api/ps/open", js.str(), 60000);
    if (!r.ok) {
        out.error = ExtractJsonString(r.body, "detail");
        if (out.error.empty()) out.error = ExtractJsonString(r.body, "error");
        if (out.error.empty()) out.error = "调用 /api/ps/open 失败（HTTP " + std::to_string(r.status) + "）";
        return out;
    }

    out.jobId = ExtractJsonString(r.body, "job_id");
    out.uiUrl = ExtractJsonString(r.body, "ui_url");
    out.ok = !out.uiUrl.empty();
    if (!out.ok) out.error = "后端未返回有效的界面地址";
    return out;
}

void CancelPsJob(const std::string& jobId) {
    if (jobId.empty()) return;
    std::wstring path = L"/api/ps/" + Utf8ToWide(jobId) + L"/cancel";
    HttpRequest(L"POST", path, "{}", 5000);
}

std::string GetPsJobStatus(const std::string& jobId) {
    if (jobId.empty()) return {};
    std::wstring path = L"/api/ps/" + Utf8ToWide(jobId) + L"/status";
    HttpResult r = HttpRequest(L"GET", path, "", 3000);
    if (!r.ok) return {};
    return ExtractJsonString(r.body, "status");
}

} // namespace cleanplate
