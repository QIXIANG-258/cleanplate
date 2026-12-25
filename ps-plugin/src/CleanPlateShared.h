#pragma once

#include <cstdint>

namespace cleanplate {

// CleanPlate.8bf 与 CleanPlateLayer.8li 共享的唯一脚本标识与键名
// ⚠ ScopeString 必须与 PiPLs.json / LayerPiPLs.json 中的 HasTerminology 完全一致

constexpr const char* kFilterScopeString = "a7f3c8e2-4b19-4d5a-9c61-2e8f0a4b5d17";
constexpr const char* kAutoScopeString   = "b9e4d1f6-7c28-4a3e-8f52-1d6a9c3e7b04";

// 4-char DescriptorKeyID（避免与 Photoshop 内置键冲突）
constexpr uint32_t kKeyPendingDir = 0x63705064u; // 'cpPd' — 交互滤镜写给自动化助手：待新建图层目录
constexpr uint32_t kKeyApplyDir   = 0x63704164u; // 'cpAd' — 自动化助手回传给滤镜：静默写入目录

// 跨模块传递的二进制元数据（写入 <jobDir>\apply_meta.bin）
constexpr uint32_t kApplyMetaMagic = 0x43504D31u; // 'CPM1'

#pragma pack(push, 1)
struct ApplyLayerMeta {
    uint32_t magic;
    int32_t  width;
    int32_t  height;
    int32_t  depth;
    int32_t  top;
    int32_t  left;
    int32_t  bottom;
    int32_t  right;
};
#pragma pack(pop)

// CleanPlateLayer.8li 导出的进程内调度入口签名：
// 由 CleanPlate.8bf 在返回前调用，通过 PostCommand 排入 Photoshop 主循环执行新建图层 + 写入。
using PostApplyFn = int (__cdecl *)(const char* dirUtf8);

} // namespace cleanplate
