#pragma once

/*
 * 像素马赛克的唯一实现：先缩小再做最近邻放大，等价于逐块取均值。
 * 缩小用 INTER_AREA 正好是块内平均，放大用 INTER_NEAREST 保证块内颜色一致。
 *
 * 输出直接写进调用方预分配缓冲（不返回 vector），少一次整层拷贝；
 * resize 在 OpenCV 内部按行分块并行。
 */

#include <algorithm>
#include <cstdint>

#include <opencv2/core.hpp>
#include <opencv2/imgproc.hpp>

namespace rocxpsmsk
{

    inline void PixelateRgba(const uint8_t *pixels, uint8_t *output, int32_t width, int32_t height,
                             int32_t channels, int32_t blockSize)
    {
        const int type = channels == 4 ? CV_8UC4 : CV_8UC3;
        // const_cast 安全：OpenCV 只在 source 上读；输出缓冲由调用方持有
        cv::Mat source(height, width, type, const_cast<uint8_t *>(pixels));
        cv::Mat destination(height, width, type, output);

        const int block = std::max(1, blockSize);
        const int smallWidth = std::max(1, (width + block - 1) / block);
        const int smallHeight = std::max(1, (height + block - 1) / block);

        cv::Mat small;
        cv::resize(source, small, cv::Size(smallWidth, smallHeight), 0, 0, cv::INTER_AREA);
        cv::resize(small, destination, cv::Size(width, height), 0, 0, cv::INTER_NEAREST);
    }

}
