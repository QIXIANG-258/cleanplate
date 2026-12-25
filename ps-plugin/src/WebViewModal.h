#pragma once

#include <windows.h>
#include <string>

namespace cleanplate {

enum class ModalOutcome {
    Apply,
    Cancel,
    Error,
};

// 打开一个原生暗色模态窗托管 Edge WebView2，直达 CleanPlate 编辑页。
// 阻塞至用户点「应用回 PS」/「取消」/ 关窗为止。
ModalOutcome RunWebViewModal(
    HMODULE hMod,
    HWND parentHwnd,
    const std::wstring& title,
    const std::wstring& url,
    std::string& outError
);

} // namespace cleanplate
