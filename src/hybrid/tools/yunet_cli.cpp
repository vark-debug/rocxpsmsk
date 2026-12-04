/*
 * 独立 CLI harness：与插件共用 YuNetRunner.h，用来和 Python/OpenCV 参考实现对齐。
 *
 * 用法：
 *   yunet_cli <model.onnx> <pixels.raw> <width> <height> <channels> <scoreThreshold>
 *
 * pixels.raw 是 8bit chunky 的 RGB（channels=3）或 RGBA（channels=4），无文件头。
 * 输出单行 JSON：{"width":W,"height":H,"faces":[{"x":..,"y":..,"width":..,"height":..,"score":..}]}
 */

#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>

#include "../src/mosaic/YuNetRunner.h"

int main(int argc, char **argv)
{
    if (argc < 7)
    {
        std::fprintf(stderr, "usage: %s <model.onnx> <pixels.raw> <width> <height> <channels> <scoreThreshold>\n", argv[0]);
        return 2;
    }

    const std::string modelPath = argv[1];
    const std::string pixelsPath = argv[2];
    const int width = std::atoi(argv[3]);
    const int height = std::atoi(argv[4]);
    const int channels = std::atoi(argv[5]);
    const double scoreThreshold = std::atof(argv[6]);

    if (width <= 0 || height <= 0 || (channels != 3 && channels != 4))
    {
        std::fprintf(stderr, "invalid width/height/channels\n");
        return 2;
    }

    const size_t expected = static_cast<size_t>(width) * static_cast<size_t>(height) * static_cast<size_t>(channels);
    std::vector<uint8_t> pixels(expected);

    FILE *file = std::fopen(pixelsPath.c_str(), "rb");
    if (file == nullptr)
    {
        std::fprintf(stderr, "cannot open %s\n", pixelsPath.c_str());
        return 2;
    }
    const size_t read = std::fread(pixels.data(), 1, expected, file);
    std::fclose(file);
    if (read != expected)
    {
        std::fprintf(stderr, "pixel size mismatch: read %zu, expected %zu\n", read, expected);
        return 2;
    }

    try
    {
        const std::vector<rocxpsmsk::DetectedBox> boxes =
            rocxpsmsk::RunYuNet(modelPath, pixels.data(), width, height, channels, scoreThreshold);

        std::printf("{\"width\":%d,\"height\":%d,\"faces\":[", width, height);
        for (size_t index = 0; index < boxes.size(); ++index)
        {
            const rocxpsmsk::DetectedBox &box = boxes[index];
            std::printf("%s{\"x\":%.4f,\"y\":%.4f,\"width\":%.4f,\"height\":%.4f,\"score\":%.6f}",
                        index == 0 ? "" : ",", box.x, box.y, box.width, box.height, box.score);
        }
        std::printf("]}\n");
    }
    catch (const std::exception &exc)
    {
        std::fprintf(stderr, "yunet failed: %s\n", exc.what());
        return 1;
    }

    return 0;
}
