#include "WebViewModal.h"

#include <WebView2.h>
#include <dwmapi.h>
#include <shlobj.h>
#include <algorithm>
#include <atomic>
#include <functional>

#pragma comment(lib, "dwmapi.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")

namespace cleanplate {

// 极简 COM 回调模板，零 WRL/ATL 依赖
template <typename Interface, typename Fn>
class CallbackImpl final : public Interface {
public:
    explicit CallbackImpl(Fn fn) : m_fn(std::move(fn)) {}

    ULONG STDMETHODCALLTYPE AddRef() override { return ++m_ref; }
    ULONG STDMETHODCALLTYPE Release() override {
        ULONG r = --m_ref;
        if (r == 0) delete this;
        return r;
    }
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == __uuidof(Interface)) {
            *ppv = static_cast<Interface*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }

    template <typename... Args>
    HRESULT STDMETHODCALLTYPE Invoke(Args... args) {
        return m_fn(args...);
    }

private:
    std::atomic<ULONG> m_ref{1};
    Fn m_fn;
};

// 显式实现三个 WebView2 回调接口（MSVC 虚表签名需精确匹配）
struct EnvCompletedHandler final : ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler {
    std::atomic<ULONG> ref{1};
    std::function<HRESULT(HRESULT, ICoreWebView2Environment*)> fn;
    explicit EnvCompletedHandler(std::function<HRESULT(HRESULT, ICoreWebView2Environment*)> f) : fn(std::move(f)) {}
    ULONG STDMETHODCALLTYPE AddRef() override { return ++ref; }
    ULONG STDMETHODCALLTYPE Release() override { ULONG r = --ref; if (!r) delete this; return r; }
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == IID_ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler) {
            *ppv = static_cast<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    HRESULT STDMETHODCALLTYPE Invoke(HRESULT hr, ICoreWebView2Environment* env) override { return fn(hr, env); }
};

struct CtrlCompletedHandler final : ICoreWebView2CreateCoreWebView2ControllerCompletedHandler {
    std::atomic<ULONG> ref{1};
    std::function<HRESULT(HRESULT, ICoreWebView2Controller*)> fn;
    explicit CtrlCompletedHandler(std::function<HRESULT(HRESULT, ICoreWebView2Controller*)> f) : fn(std::move(f)) {}
    ULONG STDMETHODCALLTYPE AddRef() override { return ++ref; }
    ULONG STDMETHODCALLTYPE Release() override { ULONG r = --ref; if (!r) delete this; return r; }
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == IID_ICoreWebView2CreateCoreWebView2ControllerCompletedHandler) {
            *ppv = static_cast<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    HRESULT STDMETHODCALLTYPE Invoke(HRESULT hr, ICoreWebView2Controller* ctrl) override { return fn(hr, ctrl); }
};

struct WebMsgHandler final : ICoreWebView2WebMessageReceivedEventHandler {
    std::atomic<ULONG> ref{1};
    std::function<HRESULT(ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs*)> fn;
    explicit WebMsgHandler(std::function<HRESULT(ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs*)> f)
        : fn(std::move(f)) {}
    ULONG STDMETHODCALLTYPE AddRef() override { return ++ref; }
    ULONG STDMETHODCALLTYPE Release() override { ULONG r = --ref; if (!r) delete this; return r; }
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == IID_IUnknown || riid == IID_ICoreWebView2WebMessageReceivedEventHandler) {
            *ppv = static_cast<ICoreWebView2WebMessageReceivedEventHandler*>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    HRESULT STDMETHODCALLTYPE Invoke(ICoreWebView2* sender, ICoreWebView2WebMessageReceivedEventArgs* args) override {
        return fn(sender, args);
    }
};

struct ModalState {
    HWND hwnd = nullptr;
    ICoreWebView2Controller* controller = nullptr;
    ICoreWebView2* webview = nullptr;
    EventRegistrationToken msgToken{};
    bool hasMsgToken = false;
    bool done = false;
    ModalOutcome outcome = ModalOutcome::Cancel;
    std::string error;
    std::wstring url;
};

static std::wstring GetWebViewUserDataDir() {
    wchar_t* appData = nullptr;
    std::wstring dir;
    if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_LocalAppData, 0, nullptr, &appData)) && appData) {
        dir = std::wstring(appData) + L"\\CleanPlate\\WebView2";
        CoTaskMemFree(appData);
    } else {
        wchar_t tmp[MAX_PATH] = {};
        GetTempPathW(MAX_PATH, tmp);
        dir = std::wstring(tmp) + L"CleanPlate\\WebView2";
    }
    return dir;
}

static LRESULT CALLBACK ModalWndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    auto* st = reinterpret_cast<ModalState*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
    switch (msg) {
        case WM_NCCREATE: {
            auto* cs = reinterpret_cast<CREATESTRUCTW*>(lp);
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(cs->lpCreateParams));
            return TRUE;
        }
        case WM_SIZE:
            if (st && st->controller) {
                RECT rc;
                GetClientRect(hwnd, &rc);
                st->controller->put_Bounds(rc);
            }
            return 0;
        case WM_SETFOCUS:
            if (st && st->controller) {
                st->controller->MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
            }
            return 0;
        case WM_PAINT: {
            PAINTSTRUCT ps;
            HDC hdc = BeginPaint(hwnd, &ps);
            RECT rc;
            GetClientRect(hwnd, &rc);
            HBRUSH bg = CreateSolidBrush(RGB(14, 14, 17));
            FillRect(hdc, &rc, bg);
            DeleteObject(bg);
            if (!st || !st->controller) {
                SetBkMode(hdc, TRANSPARENT);
                SetTextColor(hdc, RGB(160, 160, 172));
                DrawTextW(hdc, L"正在初始化 CleanPlate 画布…", -1, &rc, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
            }
            EndPaint(hwnd, &ps);
            return 0;
        }
        case WM_CLOSE:
            if (st && !st->done) {
                st->outcome = ModalOutcome::Cancel;
                st->done = true;
            }
            return 0;
        default:
            return DefWindowProcW(hwnd, msg, wp, lp);
    }
}

ModalOutcome RunWebViewModal(
    HMODULE hMod,
    HWND parentHwnd,
    const std::wstring& title,
    const std::wstring& url,
    std::string& outError
) {
    HRESULT comHr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    bool needCoUninit = (comHr == S_OK);

    static const wchar_t* kCls = L"CleanPlatePSModalWnd";
    WNDCLASSEXW wc{};
    wc.cbSize = sizeof(wc);
    wc.lpfnWndProc = ModalWndProc;
    wc.hInstance = hMod;
    wc.lpszClassName = kCls;
    wc.hCursor = LoadCursor(nullptr, IDC_ARROW);
    wc.hbrBackground = CreateSolidBrush(RGB(14, 14, 17));
    RegisterClassExW(&wc);

    // 按 Photoshop 所在显示器工作区 88% 居中展示（外观与 Nik / Portraiture 模态窗一致）
    HMONITOR mon = parentHwnd
        ? MonitorFromWindow(parentHwnd, MONITOR_DEFAULTTONEAREST)
        : MonitorFromPoint({0, 0}, MONITOR_DEFAULTTOPRIMARY);
    MONITORINFO mi{};
    mi.cbSize = sizeof(mi);
    GetMonitorInfoW(mon, &mi);
    int waW = mi.rcWork.right - mi.rcWork.left;
    int waH = mi.rcWork.bottom - mi.rcWork.top;
    int w = (int)(waW * 0.88);
    int h = (int)(waH * 0.88);
    if (w < 960) w = std::min<int>(waW, 960);
    if (h < 680) h = std::min<int>(waH, 680);
    int x = mi.rcWork.left + (waW - w) / 2;
    int y = mi.rcWork.top + (waH - h) / 2;

    ModalState st;
    st.url = url;

    HWND hwnd = CreateWindowExW(
        0,
        kCls,
        title.c_str(),
        WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN,
        x, y, w, h,
        parentHwnd,
        nullptr,
        hMod,
        &st
    );
    if (!hwnd) {
        outError = "无法创建 CleanPlate 模态窗口";
        if (needCoUninit) CoUninitialize();
        return ModalOutcome::Error;
    }
    st.hwnd = hwnd;

    BOOL dark = TRUE;
    DwmSetWindowAttribute(hwnd, 20 /* DWMWA_USE_IMMERSIVE_DARK_MODE */, &dark, sizeof(dark));

    bool parentWasEnabled = false;
    if (parentHwnd && IsWindow(parentHwnd)) {
        parentWasEnabled = IsWindowEnabled(parentHwnd) != FALSE;
        EnableWindow(parentHwnd, FALSE);
    }

    ShowWindow(hwnd, SW_SHOW);
    UpdateWindow(hwnd);
    SetForegroundWindow(hwnd);

    std::wstring userData = GetWebViewUserDataDir();
    auto* envHandler = new EnvCompletedHandler([&st](HRESULT hr, ICoreWebView2Environment* env) -> HRESULT {
        if (FAILED(hr) || !env) {
            st.error = "初始化 Edge WebView2 环境失败（请确认已安装 Microsoft Edge WebView2 Runtime）";
            st.outcome = ModalOutcome::Error;
            st.done = true;
            return S_OK;
        }
        auto* ctrlHandler = new CtrlCompletedHandler([&st](HRESULT hr2, ICoreWebView2Controller* ctrl) -> HRESULT {
            if (FAILED(hr2) || !ctrl) {
                st.error = "创建 Edge WebView2 控制器失败";
                st.outcome = ModalOutcome::Error;
                st.done = true;
                return S_OK;
            }
            st.controller = ctrl;
            st.controller->AddRef();

            // 深色背景，防止页面加载瞬间闪白
            ICoreWebView2Controller2* ctrl2 = nullptr;
            if (SUCCEEDED(ctrl->QueryInterface(IID_PPV_ARGS(&ctrl2))) && ctrl2) {
                COREWEBVIEW2_COLOR bg{255, 14, 14, 17};
                ctrl2->put_DefaultBackgroundColor(bg);
                ctrl2->Release();
            }

            if (SUCCEEDED(ctrl->get_CoreWebView2(&st.webview)) && st.webview) {
                ICoreWebView2Settings* settings = nullptr;
                if (SUCCEEDED(st.webview->get_Settings(&settings)) && settings) {
                    settings->put_AreDefaultContextMenusEnabled(FALSE);
                    settings->put_IsStatusBarEnabled(FALSE);
                    settings->put_IsZoomControlEnabled(FALSE);
                    settings->put_AreDevToolsEnabled(FALSE);
                    settings->Release();
                }

                auto* msgHandler = new WebMsgHandler(
                    [&st](ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs* args) -> HRESULT {
                        LPWSTR raw = nullptr;
                        if (SUCCEEDED(args->TryGetWebMessageAsString(&raw)) && raw) {
                            std::wstring m(raw);
                            CoTaskMemFree(raw);
                            if (m == L"apply") {
                                st.outcome = ModalOutcome::Apply;
                                st.done = true;
                            } else if (m == L"cancel") {
                                st.outcome = ModalOutcome::Cancel;
                                st.done = true;
                            }
                        }
                        return S_OK;
                    }
                );
                if (SUCCEEDED(st.webview->add_WebMessageReceived(msgHandler, &st.msgToken))) {
                    st.hasMsgToken = true;
                }
                msgHandler->Release();

                RECT rc;
                GetClientRect(st.hwnd, &rc);
                st.controller->put_Bounds(rc);
                st.controller->put_IsVisible(TRUE);
                st.webview->Navigate(st.url.c_str());
                st.controller->MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
            } else {
                st.error = "获取 CoreWebView2 实例失败";
                st.outcome = ModalOutcome::Error;
                st.done = true;
            }
            return S_OK;
        });
        HRESULT r = env->CreateCoreWebView2Controller(st.hwnd, ctrlHandler);
        ctrlHandler->Release();
        if (FAILED(r)) {
            st.error = "调用 CreateCoreWebView2Controller 失败";
            st.outcome = ModalOutcome::Error;
            st.done = true;
        }
        return S_OK;
    });

    HRESULT hrEnv = CreateCoreWebView2EnvironmentWithOptions(nullptr, userData.c_str(), nullptr, envHandler);
    envHandler->Release();
    if (FAILED(hrEnv)) {
        st.error = "找不到 Microsoft Edge WebView2 Runtime，请先安装 WebView2 运行时。";
        st.outcome = ModalOutcome::Error;
        st.done = true;
    }

    // 模态消息循环
    MSG msg;
    while (!st.done && GetMessageW(&msg, nullptr, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }

    // 严格先释放 WebView2，再恢复父窗口，再销毁本窗口
    if (st.webview) {
        if (st.hasMsgToken) {
            st.webview->remove_WebMessageReceived(st.msgToken);
        }
        st.webview->Release();
        st.webview = nullptr;
    }
    if (st.controller) {
        st.controller->Close();
        st.controller->Release();
        st.controller = nullptr;
    }

    if (parentHwnd && IsWindow(parentHwnd)) {
        if (parentWasEnabled) EnableWindow(parentHwnd, TRUE);
        SetForegroundWindow(parentHwnd);
    }

    DestroyWindow(hwnd);
    if (needCoUninit) CoUninitialize();

    outError = st.error;
    return st.outcome;
}

} // namespace cleanplate
