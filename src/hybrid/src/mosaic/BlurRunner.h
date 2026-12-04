#pragma once

/*
 * 高斯模糊的唯一实现，插件（module.cpp）与 JS 兜底路径共用同一套参数语义。
 * 输入：8bit chunky RGB/RGBA；结果直接写进调用方预分配的输出缓冲，
 * 不再返回 vector，省掉一次整层拷贝。
 *
 * 性能要点：
 * 1. 真高斯核长随 sigma 线性增长（sigma=30 时核约 241 抽头，32MP 图要上百亿次乘加），
 *    是整图处理最大的耗时项。这里按半径先做面积缩小、在小图上做高斯、再放大回原尺寸：
 *    模糊本身抹掉高频，降采样误差在视觉上不可见，计算量却降到约 1/scale²。
 * 2. OpenCV 的 GaussianBlur / resize 内部按行分块并行（pthreads 后端），
 *    单次调用即可吃满多核。
 * 3. 输出缓冲预分配并直接作为目标 Mat，避免「再分配 + memcpy」一次整层拷贝。
 */

#include <algorithm>
#include <cmath>
#include <cstdint>

#include <opencv2/core.hpp>
#include <opencv2/imgproc.hpp>

namespace rocxpsmsk
{

    /**
     * radius 沿用 Photoshop 的"半径"语义，取 sigma = radius * 0.6，
     * 与 JS 版三次盒式模糊的等效 sigma 对齐。
     * scale > 1 时先在缩略图上做高斯，再双线性放大回原尺寸。
     */
    inline void GaussianBlurRgba(const uint8_t *pixels, uint8_t *output, int32_t width, int32_t height,
                                 int32_t channels, double radius)
    {
        const int type = channels == 4 ? CV_8UC4 : CV_8UC3;
        // const_cast 安全：OpenCV 只在 source 上读；输出缓冲由调用方持有
        cv::Mat source(height, width, type, const_cast<uint8_t *>(pixels));
        cv::Mat destination(height, width, type, output);

        const double sigma = std::max(0.1, radius * 0.6);

        // 小半径直接全分辨率算：核很短，降采样反而多两次整层读写
        int scale = 1;
        if (sigma >= 3.0)
            scale = std::min(6, std::max(1, static_cast<int>(std::lround(sigma / 6.0))));

        if (scale <= 1)
        {
            cv::GaussianBlur(source, destination, cv::Size(0, 0), sigma, sigma, cv::BORDER_REPLICATE);
            return;
        }

        const int smallWidth = std::max(1, width / scale);
        const int smallHeight = std::max(1, height / scale);
        cv::Mat small;
        cv::Mat blurredSmall;
        cv::resize(source, small, cv::Size(smallWidth, smallHeight), 0, 0, cv::INTER_AREA);
        cv::GaussianBlur(small, blurredSmall, cv::Size(0, 0), sigma / scale, sigma / scale, cv::BORDER_REPLICATE);
        cv::resize(blurredSmall, destination, cv::Size(width, height), 0, 0, cv::INTER_LINEAR);
    }

}
