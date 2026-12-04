#pragma once

/*
 * YuNet 推理的唯一实现，插件（module.cpp）与独立 CLI harness 共用。
 * 输入：8bit chunky RGB/RGBA；输出：送检图像坐标系下的 [x, y, w, h, score]。
 */

#include <cmath>
#include <cstdint>
#include <map>
#include <mutex>
#include <stdexcept>
#include <string>
#include <vector>

#include <opencv2/core.hpp>
#include <opencv2/imgproc.hpp>
#include <opencv2/objdetect/face.hpp>

namespace rocxpsmsk
{

    struct DetectedBox
    {
        double x;
        double y;
        double width;
        double height;
        double score;
    };

    namespace detail
    {

        /*
         * FaceDetectorYN 的 scoreThreshold 在 create() 时固定，detector 本身也非线程安全。
         * 因此按模型路径缓存，阈值变化时重建；推理全程持锁，避免并发调用踩到同一个 detector。
         */
        struct DetectorSlot
        {
            cv::Ptr<cv::FaceDetectorYN> detector;
            double scoreThreshold = -1;
            int inputWidth = 0;
            int inputHeight = 0;
        };

        inline std::mutex &DetectorMutex()
        {
            static std::mutex mutex;
            return mutex;
        }

        inline std::map<std::string, DetectorSlot> &DetectorSlots()
        {
            static std::map<std::string, DetectorSlot> slots;
            return slots;
        }

    } // namespace detail

    inline std::vector<DetectedBox> RunYuNet(const std::string &modelPath,
                                             const uint8_t *pixels,
                                             int width,
                                             int height,
                                             int channels,
                                             double scoreThreshold)
    {
        std::lock_guard<std::mutex> lock(detail::DetectorMutex());

        detail::DetectorSlot &slot = detail::DetectorSlots()[modelPath];
        if (slot.detector.empty() || std::fabs(slot.scoreThreshold - scoreThreshold) > 1e-6)
        {
            slot.detector = cv::FaceDetectorYN::create(modelPath,
                                                       "",
                                                       cv::Size(width, height),
                                                       static_cast<float>(scoreThreshold),
                                                       0.3f,
                                                       5000);
            slot.scoreThreshold = scoreThreshold;
            slot.inputWidth = width;
            slot.inputHeight = height;
        }
        else if (slot.inputWidth != width || slot.inputHeight != height)
        {
            slot.detector->setInputSize(cv::Size(width, height));
            slot.inputWidth = width;
            slot.inputHeight = height;
        }

        if (slot.detector.empty())
            throw std::runtime_error("YuNet 初始化失败：" + modelPath);

        // RGB(A) 8bit chunky -> BGR：FaceDetectorYN 只接受 CV_8UC3 BGR
        const int sourceType = channels == 4 ? CV_8UC4 : CV_8UC3;
        cv::Mat source(height, width, sourceType, const_cast<uint8_t *>(pixels));
        cv::Mat bgr;
        cv::cvtColor(source, bgr, channels == 4 ? cv::COLOR_RGBA2BGR : cv::COLOR_RGB2BGR);

        cv::Mat faces;
        slot.detector->detect(bgr, faces);

        // YuNet 每行 15 列：x, y, w, h, 五点关键点, score
        std::vector<DetectedBox> boxes;
        for (int row = 0; row < faces.rows; ++row)
        {
            const float *data = faces.ptr<float>(row);
            const double score = data[14];
            if (score < scoreThreshold)
                continue;
            boxes.push_back({data[0], data[1], data[2], data[3], score});
        }
        return boxes;
    }

} // namespace rocxpsmsk
