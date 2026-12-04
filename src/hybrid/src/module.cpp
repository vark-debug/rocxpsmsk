/************************************************************************
 * Copyright 2022 Adobe
 * All Rights Reserved.
 *
 * NOTICE: Adobe permits you to use, modify, and distribute this file in
 * accordance with the terms of the Adobe license agreement accompanying
 * it.
 *************************************************************************
 */

#include <exception>
#include <stdexcept>
#include <string>

#include <cerrno>
#include <cmath>
#include <cstdio>
#include <cstdint>
#include <cstring>
#include <memory>
#include <iostream>
#include <vector>
#include <thread>

#ifdef _WIN32
#include <windows.h>
#endif

#include "../src/utilities/UxpAddon.h"
#include "../src/utilities/UxpTask.h"
#include "../src/utilities/UxpValue.h"
#include "mosaic/YuNetRunner.h"
#include "mosaic/BlurRunner.h"
#include "mosaic/MosaicRunner.h"

namespace
{

    std::string execWin(const char *cmd)
    {
#ifdef _WIN32
        try
        {
            std::string result;
            HANDLE hPipeRead, hPipeWrite;

            SECURITY_ATTRIBUTES saAttr = {sizeof(SECURITY_ATTRIBUTES)};
            saAttr.bInheritHandle = TRUE; // Ensure the read handle to the pipe for STDOUT is inherited.
            saAttr.lpSecurityDescriptor = NULL;

            // Create a pipe for the child process's STDOUT.
            if (!CreatePipe(&hPipeRead, &hPipeWrite, &saAttr, 0))
                throw std::runtime_error("Failed to create pipe");

            STARTUPINFOA si = {sizeof(STARTUPINFOA)};
            si.dwFlags = STARTF_USESHOWWINDOW | STARTF_USESTDHANDLES;
            si.hStdOutput = hPipeWrite;
            si.hStdError = hPipeWrite;
            si.wShowWindow = SW_HIDE; // Prevents cmd window from flashing.
                                      // Requires STARTF_USESHOWWINDOW in dwFlags.

            PROCESS_INFORMATION pi = {0};

            std::string commandStr = cmd;
            if (commandStr.find(".exe") == std::string::npos)
            {
                // Prepend with cmd.exe path and /C switch
                commandStr = "C:\\Windows\\System32\\cmd.exe /C " + commandStr;
            }

            // Create a child process that uses the previously created pipes for STDOUT.
            if (!CreateProcessA(NULL, (LPSTR)commandStr.c_str(), NULL, NULL, TRUE, 0, NULL, NULL, &si, &pi))
            {
                CloseHandle(hPipeWrite);
                CloseHandle(hPipeRead);
                std::string msg = "Failed to create process";
                return msg;
            }

            CloseHandle(hPipeWrite); // Close the write end of the pipe before reading from the read end of the pipe.

            // Read output from the child process's pipe for STDOUT and write to the parent process's pipe for STDOUT.
            DWORD dwRead;
            CHAR chBuf[4096];
            bool bSuccess = FALSE;
            for (;;)
            {
                bSuccess = ReadFile(hPipeRead, chBuf, 4096, &dwRead, NULL);
                if (!bSuccess || dwRead == 0)
                    break;

                std::string part(chBuf, dwRead);
                result += part;
            }

            CloseHandle(hPipeRead);

            // Wait for the child process to exit.
            WaitForSingleObject(pi.hProcess, INFINITE);

            // Close process and thread handles.
            CloseHandle(pi.hProcess);
            CloseHandle(pi.hThread);

            return result;
        }
        catch (int err)
        {
            return std::to_string(err);
        }
#else
        // For return empty for non-Windows systems
        return "";
#endif
    }

    std::string execMac(const char *cmd)
    {
        char buffer[128];
        std::string result = "";

#ifdef __APPLE__
        FILE *pipe = popen(cmd, "r");
#elif _WIN32
        FILE *pipe = _popen(cmd, "r");
#endif

        if (!pipe)
            throw std::runtime_error("popen() failed!");
        try
        {
            while (fgets(buffer, sizeof buffer, pipe) != NULL)
            {
                result += buffer;
            }
        }
        catch (...)
        {
#ifdef __APPLE__
            pclose(pipe);
#elif _WIN32
            _pclose(pipe);
#endif
            throw;
        }
#ifdef __APPLE__
        pclose(pipe);
#elif _WIN32
        _pclose(pipe);
#endif
        return result;
    }

    addon_value ExecSync(addon_env env, addon_callback_info info)
    {
        addon_status status;
        addon_value msg;
        size_t argc = 1;
        addon_value argv[1];

        status = UxpAddonApis.uxp_addon_get_cb_info(env, info, &argc, argv, NULL, NULL);
        if (status != addon_ok)
        {
            UxpAddonApis.uxp_addon_throw_error(env, NULL, "Failed to pass the arguments");
        }

        // Get length of param
        size_t name_length;
        status = UxpAddonApis.uxp_addon_get_value_string_utf8(env, argv[0], NULL, 0, &name_length);

        char *name = new char[name_length + 1];
        if (name == nullptr)
        {
            UxpAddonApis.uxp_addon_throw_error(env, NULL, "Invalid function name allocation");
            return nullptr;
        }

        // Get value of param
        status = UxpAddonApis.uxp_addon_get_value_string_utf8(env, argv[0], name, name_length + 1, &name_length);
        name[name_length] = '\0';

        std::string output;

#ifdef __APPLE__
        // Mac Code
        output = execMac(name);
#elif _WIN32
        output = execWin(name);
#else

#endif

        status = UxpAddonApis.uxp_addon_create_string_utf8(env, output.c_str(), output.size(), &msg);
        if (status != addon_ok)
        {
            UxpAddonApis.uxp_addon_throw_error(env, NULL, "Unable to create string");
        }
        delete[] name; // Delete the dynamically allocated memory
        return msg;

        // return nullptr;
    }

    /*
     * The UXP Hybrid APIs have hard restrictions around thread usage
     *
     * For a simple async function example, reference MyAsyncEcho(), however note that this method
     * would lock up the App or Plugin depending on where the time-consuming task is placed in
     * the workflow.
     *
     * Running ExecSync() on the Main Thread would lock up the entire host app
     * Running ExecSync() on the Scripting Thread would lock up the entire UXP Plugin
     *
     * In order for Exec() to function asynchronously without locking up either the app or plugin
     * a series of thread spawns is required, and the sequence and rules around each sequence is crucial.
     *
     * Rules for Threading in UXP Hybrid
     * - The function must both start and complete in the Scripting thread (not the Main thread or spawned threads)
     * - Threads can only be spawned from the Main thread
     * - Tasks can only be scheduled on the Main thread from the Scripting thread
     * - Tasks can be scheduled on the Scripting thread from the Main thread or Spawned thread
     * - No UXP Values can be parsed, created, or updated in a Spawned thread, shared pointers must be used instead
     * - No UXP completion functions (e.g. uxp_addon_reject_deferred() or uxp_addon_resolve_deferred() ) can be run from non-scripting threads
     *
     * To satisfy these strict threading requirements, the function below follows this structure:
     * 1. [Scripting Thread] Start, Parse Command, Create Shared Pointers, Schedule task on Main thread
     * 2. [Main Thread] Move command from UXP value to string for spawned thread, spawn and detach from thread
     * 3. [Spawned Thread] Recieve command and run on appropriate OS (non-blocking), schedule task on Scripting thread
     * 4. [Scripting Thread] Recieve command result and either return as a resolve or reject
     *
     * Some additional documentation from Adobe can be found in the console: https://developer.adobe.com/console/62873/servicesandapis/ps (UXP Hybrid Plugin SDK)
     */
    addon_value Exec(addon_env env, addon_callback_info info)
    {
        try
        {
            addon_value arg1;
            size_t argc = 1;

            Check(UxpAddonApis.uxp_addon_get_cb_info(env, info, &argc, &arg1, nullptr, nullptr));

            Value stdValue(env, arg1);

            // Create shared pointers to be used in each thread step
            auto valuePtr = std::make_shared<Value>(std::move(stdValue));
            auto outputPtr = std::make_shared<std::string>();
            auto isErrorPtr = std::make_shared<bool>(false);

            auto scriptThreadHandler = [outputPtr, isErrorPtr](Task &task, addon_env env, addon_deferred deferred)
            {
                HandlerScope scope(env);

                addon_value resultValue;

                Check(UxpAddonApis.uxp_addon_create_string_utf8(env, outputPtr->c_str(), outputPtr->size(), &resultValue));
                if (*isErrorPtr == true)
                {
                    Check(UxpAddonApis.uxp_addon_reject_deferred(env, deferred, resultValue));
                }
                else
                {
                    Check(UxpAddonApis.uxp_addon_resolve_deferred(env, deferred, resultValue));
                }
            };

            auto mainThreadHandler = [valuePtr, outputPtr, isErrorPtr, scriptThreadHandler](Task &task)
            {
                try
                {
                    auto taskPtr = task.shared_from_this();

                    std::string command = valuePtr->GetString();

                    // Spawned Thread
                    std::thread([taskPtr, outputPtr, isErrorPtr, command, scriptThreadHandler]()
                                {
                            try
                            {
#ifdef __APPLE__
                                *outputPtr = execMac(command.c_str());
#elif _WIN32
                                *outputPtr = execWin(command.c_str());
#endif
                                taskPtr->ScheduleOnScriptingThread(scriptThreadHandler);
                            }
                            catch (...)
                            {
                                *outputPtr = "ERROR";
                                *isErrorPtr = true;
                                taskPtr->ScheduleOnScriptingThread(scriptThreadHandler);
                            } })
                        .detach();
                }
                catch (...)
                {
                    std::string errMsg = "There was an error.";
                    *isErrorPtr = true;
                }
            };

            auto task = Task::Create();
            return task->ScheduleOnMainThread(env, mainThreadHandler);
        }
        catch (...)
        {
            return CreateErrorFromException(env);
        }
    }

    // Adobe SDK Examples

    /*
     * The function is used to return 'hello world' message.
     * Javascript equivalent function() { return 'hello world'; }; in C++
     * No entry point should throw an exception. The implementation must use try/catch
     * and return nullptr if an exception was caught.
     * This method is invoked on the JavaScript thread.
     */
    addon_value MyFunction(addon_env env, addon_callback_info info)
    {
        try
        {
            addon_value message = nullptr;
            Check(UxpAddonApis.uxp_addon_create_string_utf8(env, "hello world", 11, &message));
            return message;
        }
        catch (...)
        {
            return CreateErrorFromException(env);
        }
    }

    /*
     * This function will echo the provided argument after converting to and from a
     * standard value type.
     * No entry point should throw an exception. The implementation must use try/catch
     * and return nullptr if an exception was caught.
     * This method is invoked on the JavaScript thread.
     */
    addon_value MyEcho(addon_env env, addon_callback_info info)
    {
        try
        {
            // Allocate space for the first argument
            addon_value arg1;
            size_t argc = 1;
            Check(UxpAddonApis.uxp_addon_get_cb_info(env, info, &argc, &arg1, nullptr, nullptr));

            // Convert the first argument to a value that can be retained past the
            // return from this function. This is needed if you want to pass arguments
            // to an asynchronous/deferred task handler
            Value stdValue(env, arg1);

            return stdValue.Convert(env);
        }
        catch (...)
        {
            return CreateErrorFromException(env);
        }
    }

    /*
     * This function will echo the provided argument after converting to and from a
     * standard value type.
     * The implementation illustrates how to create an asynchronous task, where the
     * initial call returns a promise/deferred which is then later resolved.
     * No entry point should throw an exception. The implementation must use try/catch
     * and return nullptr if an exception was caught.
     * This method is invoked on the JavaScript thread.
     */
    addon_value MyAsyncEcho(addon_env env, addon_callback_info info)
    {
        try
        {
            // Allocate space for the first argument
            addon_value arg1;
            size_t argc = 1;
            Check(UxpAddonApis.uxp_addon_get_cb_info(env, info, &argc, &arg1, nullptr, nullptr));

            // Convert the first argument to a value that can be retained past the
            // return from this function. This is needed if you want to pass arguments
            // to an asynchronous/deferred task hand;er
            Value stdValue(env, arg1);

            // Create a heap copy using move. This prevents a deep copy of the data & we can pass that
            // ptr to another context
            std::shared_ptr<Value> valuePtr(std::make_shared<Value>(std::move(stdValue)));

            auto scriptThreadHandler = [](Task &task, addon_env env, addon_deferred deferred)
            {
                try
                {
                    HandlerScope scope(env);
                    bool isError = false;
                    const Value &result = task.GetResult(isError);
                    addon_value resultValue = result.Convert(env);

                    if (isError)
                        Check(UxpAddonApis.uxp_addon_reject_deferred(env, deferred, resultValue));
                    else
                        Check(UxpAddonApis.uxp_addon_resolve_deferred(env, deferred, resultValue));
                }
                catch (...)
                {
                }
            };

            auto mainThreadHandler = [valuePtr, scriptThreadHandler](Task &task)
            {
                try
                {
                    task.SetResult(std::move(*(valuePtr.get())), false);
                    task.ScheduleOnScriptingThread(scriptThreadHandler);
                }
                catch (...)
                {
                }
            };

            auto task = Task::Create();
            return task->ScheduleOnMainThread(env, mainThreadHandler);
        }
        catch (...)
        {
            return CreateErrorFromException(env);
        }
    }

    // 人脸检测通道（二进制链路 + YuNet 推理）

    addon_value RejectedPromise(addon_env env, const char *message)
    {
        try
        {
            addon_deferred deferred = nullptr;
            addon_value promise = nullptr;
            Check(UxpAddonApis.uxp_addon_create_promise(env, &deferred, &promise));

            addon_value reason = nullptr;
            Check(UxpAddonApis.uxp_addon_create_string_utf8(env, message, strlen(message), &reason));
            Check(UxpAddonApis.uxp_addon_reject_deferred(env, deferred, reason));
            return promise;
        }
        catch (...)
        {
            return nullptr;
        }
    }

    /*
     * 只接受 Uint8Array：先拿底层 ArrayBuffer 的裸指针，再按 byteOffset/byteLength
     * 拷贝进自持缓冲。脚本线程结束后 addon_value 即失效，指针不能跨线程保留。
     */
    std::shared_ptr<std::vector<uint8_t>> CopyPixels(addon_env env, addon_value value)
    {
        bool isTypedArray = false;
        Check(UxpAddonApis.uxp_addon_is_typedarray(env, value, &isTypedArray));
        if (!isTypedArray)
            throw std::runtime_error("pixels 必须是 Uint8Array");

        addon_value bufferValue = nullptr;
        Check(UxpAddonApis.uxp_addon_get_named_property(env, value, "buffer", &bufferValue));

        void *rawData = nullptr;
        size_t bufferLength = 0;
        Check(UxpAddonApis.uxp_addon_get_arraybuffer_info(env, bufferValue, &rawData, &bufferLength));

        addon_value offsetValue = nullptr;
        addon_value lengthValue = nullptr;
        Check(UxpAddonApis.uxp_addon_get_named_property(env, value, "byteOffset", &offsetValue));
        Check(UxpAddonApis.uxp_addon_get_named_property(env, value, "byteLength", &lengthValue));

        double byteOffset = 0;
        double byteLength = 0;
        Check(UxpAddonApis.uxp_addon_get_value_double(env, offsetValue, &byteOffset));
        Check(UxpAddonApis.uxp_addon_get_value_double(env, lengthValue, &byteLength));

        if (byteOffset < 0 || byteLength <= 0 || byteOffset + byteLength > static_cast<double>(bufferLength))
            throw std::runtime_error("pixels 的 byteOffset/byteLength 非法");

        const uint8_t *begin = static_cast<const uint8_t *>(rawData) + static_cast<size_t>(byteOffset);
        return std::make_shared<std::vector<uint8_t>>(begin, begin + static_cast<size_t>(byteLength));
    }

    /** 模型文件可读性探针结果；PS 沙箱内 fopen 能否成功就是看这个 */
    struct ModelFileInfo
    {
        bool readable = false;
        long long size = 0;
        std::string message;
    };

    ModelFileInfo InspectModelFile(const std::string &path)
    {
        ModelFileInfo info;
        if (path.empty())
        {
            info.message = "modelPath 为空";
            return info;
        }

        FILE *file = std::fopen(path.c_str(), "rb");
        if (file == nullptr)
        {
            const int openErrno = errno;
            info.message = "打不开模型文件 " + path + "（errno " + std::to_string(openErrno) + "：" + std::strerror(openErrno) + "）";
            return info;
        }

        std::fseek(file, 0, SEEK_END);
        info.size = static_cast<long long>(std::ftell(file));
        std::fclose(file);

        info.readable = info.size > 0;
        info.message = info.readable ? "OK" : "模型文件为空";
        return info;
    }

    std::string ReadStringArg(addon_env env, addon_value value, const char *label)
    {
        size_t length = 0;
        if (UxpAddonApis.uxp_addon_get_value_string_utf8(env, value, nullptr, 0, &length) != addon_ok)
            throw std::runtime_error(std::string(label) + " 必须是字符串");

        std::vector<char> buffer(length + 1, '\0');
        Check(UxpAddonApis.uxp_addon_get_value_string_utf8(env, value, buffer.data(), buffer.size(), &length));
        return std::string(buffer.data(), length);
    }

    /*
     * probe_file(path) -> { readable, size, message }
     * 同步实现：只做一次 fopen/fseek/ftell，用于在 PS 沙箱内确认模型路径可读。
     */
    addon_value ProbeFile(addon_env env, addon_callback_info info)
    {
        try
        {
            addon_value arg1;
            size_t argc = 1;
            Check(UxpAddonApis.uxp_addon_get_cb_info(env, info, &argc, &arg1, nullptr, nullptr));

            const std::string path = ReadStringArg(env, arg1, "path");
            const ModelFileInfo fileInfo = InspectModelFile(path);

            Value result(Value::Kind::map);
            Value::MapType &map = result.GetMap();
            map.emplace("readable", Value(fileInfo.readable));
            map.emplace("size", Value(static_cast<double>(fileInfo.size)));
            map.emplace("message", Value(fileInfo.message));
            return result.Convert(env);
        }
        catch (const std::exception &exc)
        {
            UxpAddonApis.uxp_addon_throw_error(env, nullptr, exc.what());
            return nullptr;
        }
        catch (...)
        {
            UxpAddonApis.uxp_addon_throw_error(env, nullptr, "probe_file 参数解析失败");
            return nullptr;
        }
    }

    /*
     * detect_faces(pixels, width, height, channels, scoreThreshold, modelPath)
     *
     * 位置参数而非对象参数：对象会走 UxpValue 的 map 展开，像素缓冲必须走 typed array 通道。
     * 异步沿用四段式：脚本线程解析并拷贝像素 -> 主线程派生线程 -> 派生线程推理 -> 脚本线程 resolve。
     */
    addon_value DetectFaces(addon_env env, addon_callback_info info)
    {
        addon_value argv[6];
        size_t argc = 6;

        addon_status status = UxpAddonApis.uxp_addon_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
        if (status != addon_ok || argc < 6)
            return RejectedPromise(env, "detect_faces 需要 6 个参数");

        try
        {
            auto pixels = CopyPixels(env, argv[0]);
            if (pixels->empty())
                throw std::runtime_error("pixels 为空");

            double widthValue = 0;
            double heightValue = 0;
            double channelsValue = 0;
            double scoreThreshold = 0.5;
            Check(UxpAddonApis.uxp_addon_get_value_double(env, argv[1], &widthValue));
            Check(UxpAddonApis.uxp_addon_get_value_double(env, argv[2], &heightValue));
            Check(UxpAddonApis.uxp_addon_get_value_double(env, argv[3], &channelsValue));
            Check(UxpAddonApis.uxp_addon_get_value_double(env, argv[4], &scoreThreshold));

            const std::string modelPath = ReadStringArg(env, argv[5], "modelPath");

            const int32_t width = static_cast<int32_t>(widthValue);
            const int32_t height = static_cast<int32_t>(heightValue);
            const int32_t channels = static_cast<int32_t>(channelsValue);

            if (width <= 0 || height <= 0)
                throw std::runtime_error("width/height 必须为正数");
            if (channels != 3 && channels != 4)
                throw std::runtime_error("channels 只能是 3（RGB）或 4（RGBA）");
            if (pixels->size() != static_cast<size_t>(width) * static_cast<size_t>(height) * static_cast<size_t>(channels))
                throw std::runtime_error("pixels 长度与 width/height/channels 不匹配");
            if (scoreThreshold < 0.0 || scoreThreshold > 1.0)
                throw std::runtime_error("scoreThreshold 必须在 0~1 之间");

            const ModelFileInfo modelFile = InspectModelFile(modelPath);
            if (!modelFile.readable)
                throw std::runtime_error(modelFile.message);

            auto outputPtr = std::make_shared<Value>(Value::Kind::map);
            auto errorPtr = std::make_shared<std::string>();

            auto scriptThreadHandler = [outputPtr, errorPtr](Task &task, addon_env handlerEnv, addon_deferred deferred)
            {
                HandlerScope scope(handlerEnv);

                if (!errorPtr->empty())
                {
                    addon_value reason = nullptr;
                    Check(UxpAddonApis.uxp_addon_create_string_utf8(handlerEnv, errorPtr->c_str(), errorPtr->size(), &reason));
                    Check(UxpAddonApis.uxp_addon_reject_deferred(handlerEnv, deferred, reason));
                    return;
                }

                addon_value resultValue = outputPtr->Convert(handlerEnv);
                Check(UxpAddonApis.uxp_addon_resolve_deferred(handlerEnv, deferred, resultValue));
            };

            auto mainThreadHandler = [pixels, width, height, channels, scoreThreshold, modelPath,
                                      outputPtr, errorPtr, scriptThreadHandler](Task &task)
            {
                auto taskPtr = task.shared_from_this();

                std::thread([taskPtr, pixels, width, height, channels, scoreThreshold, modelPath,
                             outputPtr, errorPtr, scriptThreadHandler]()
                            {
                                try
                                {
                                    const std::vector<rocxpsmsk::DetectedBox> boxes = rocxpsmsk::RunYuNet(modelPath, pixels->data(),
                                                                                                        width, height, channels, scoreThreshold);

                                    Value facesValue(Value::Kind::list);
                                    Value::ListType &faces = facesValue.GetList();
                                    for (const rocxpsmsk::DetectedBox &box : boxes)
                                    {
                                        Value faceValue(Value::Kind::map);
                                        Value::MapType &face = faceValue.GetMap();
                                        face.emplace("x", Value(box.x));
                                        face.emplace("y", Value(box.y));
                                        face.emplace("width", Value(box.width));
                                        face.emplace("height", Value(box.height));
                                        face.emplace("score", Value(box.score));
                                        faces.emplace_back(std::move(faceValue));
                                    }

                                    Value::MapType &map = outputPtr->GetMap();
                                    map.emplace("width", Value(static_cast<double>(width)));
                                    map.emplace("height", Value(static_cast<double>(height)));
                                    map.emplace("faces", std::move(facesValue));

                                    taskPtr->ScheduleOnScriptingThread(scriptThreadHandler);
                                }
                                catch (const std::exception &exc)
                                {
                                    *errorPtr = exc.what();
                                    taskPtr->ScheduleOnScriptingThread(scriptThreadHandler);
                                }
                                catch (...)
                                {
                                    *errorPtr = "detect_faces 执行失败";
                                    taskPtr->ScheduleOnScriptingThread(scriptThreadHandler);
                                } })
                    .detach();
            };

            auto task = Task::Create();
            return task->ScheduleOnMainThread(env, mainThreadHandler);
        }
        catch (const std::exception &exc)
        {
            return RejectedPromise(env, exc.what());
        }
        catch (...)
        {
            return RejectedPromise(env, "detect_faces 参数解析失败");
        }
    }

    enum class PixelTransform
    {
        Blur,
        Mosaic,
    };

    /*
     * blur_rgba(pixels, width, height, channels, radius) -> Uint8Array
     * mosaic_rgba(pixels, width, height, channels, blockSize) -> Uint8Array
     *
     * 像素计算挪到 C++：OpenCV 内部多线程，比 JS 逐像素循环快一个量级。
     * 同样走四段式异步；结果通过 ArrayBuffer + Uint8Array 视图 resolve 回 JS。
     */
    addon_value RunPixelTransform(addon_env env, addon_callback_info info, PixelTransform kind, const char *functionName)
    {
        addon_value argv[5];
        size_t argc = 5;

        addon_status status = UxpAddonApis.uxp_addon_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
        if (status != addon_ok || argc < 5)
            return RejectedPromise(env, "需要 5 个参数：pixels, width, height, channels, amount");

        try
        {
            auto pixels = CopyPixels(env, argv[0]);
            if (pixels->empty())
                throw std::runtime_error("pixels 为空");

            double widthValue = 0;
            double heightValue = 0;
            double channelsValue = 0;
            double amountValue = 0;
            Check(UxpAddonApis.uxp_addon_get_value_double(env, argv[1], &widthValue));
            Check(UxpAddonApis.uxp_addon_get_value_double(env, argv[2], &heightValue));
            Check(UxpAddonApis.uxp_addon_get_value_double(env, argv[3], &channelsValue));
            Check(UxpAddonApis.uxp_addon_get_value_double(env, argv[4], &amountValue));

            const int32_t width = static_cast<int32_t>(widthValue);
            const int32_t height = static_cast<int32_t>(heightValue);
            const int32_t channels = static_cast<int32_t>(channelsValue);

            if (width <= 0 || height <= 0)
                throw std::runtime_error("width/height 必须为正数");
            if (channels != 3 && channels != 4)
                throw std::runtime_error("channels 只能是 3（RGB）或 4（RGBA）");
            if (pixels->size() != static_cast<size_t>(width) * static_cast<size_t>(height) * static_cast<size_t>(channels))
                throw std::runtime_error("pixels 长度与 width/height/channels 不匹配");
            if (amountValue <= 0.0)
                throw std::runtime_error("amount 必须为正数");

            auto outputPtr = std::make_shared<std::vector<uint8_t>>();
            auto errorPtr = std::make_shared<std::string>();

            auto scriptThreadHandler = [outputPtr, errorPtr](Task &task, addon_env handlerEnv, addon_deferred deferred)
            {
                HandlerScope scope(handlerEnv);

                if (!errorPtr->empty())
                {
                    addon_value reason = nullptr;
                    Check(UxpAddonApis.uxp_addon_create_string_utf8(handlerEnv, errorPtr->c_str(), errorPtr->size(), &reason));
                    Check(UxpAddonApis.uxp_addon_reject_deferred(handlerEnv, deferred, reason));
                    return;
                }

                void *bufferData = nullptr;
                addon_value arrayBuffer = nullptr;
                Check(UxpAddonApis.uxp_addon_create_arraybuffer(handlerEnv, outputPtr->size(), &bufferData, &arrayBuffer));
                if (bufferData != nullptr && !outputPtr->empty())
                    std::memcpy(bufferData, outputPtr->data(), outputPtr->size());

                addon_value typedArray = nullptr;
                Check(UxpAddonApis.uxp_addon_create_typedarray(handlerEnv, addon_uint8_array, outputPtr->size(),
                                                              arrayBuffer, 0, &typedArray));
                Check(UxpAddonApis.uxp_addon_resolve_deferred(handlerEnv, deferred, typedArray));
            };

            auto mainThreadHandler = [pixels, width, height, channels, amountValue, kind, functionName, outputPtr, errorPtr, scriptThreadHandler](Task &task)
            {
                auto taskPtr = task.shared_from_this();

                std::thread([taskPtr, pixels, width, height, channels, amountValue, kind, functionName, outputPtr, errorPtr, scriptThreadHandler]()
                            {
                                try
                                {
                                    // 预分配输出后直接让 OpenCV 写进去，省掉「返回 vector 再赋值」的整层拷贝
                                    const size_t byteLength = static_cast<size_t>(width) * static_cast<size_t>(height) *
                                                              static_cast<size_t>(channels);
                                    outputPtr->assign(byteLength, 0);
                                    if (kind == PixelTransform::Blur)
                                        rocxpsmsk::GaussianBlurRgba(pixels->data(), outputPtr->data(), width, height,
                                                                   channels, amountValue);
                                    else
                                        rocxpsmsk::PixelateRgba(pixels->data(), outputPtr->data(), width, height, channels,
                                                               static_cast<int32_t>(std::lround(amountValue)));
                                    taskPtr->ScheduleOnScriptingThread(scriptThreadHandler);
                                }
                                catch (const std::exception &exc)
                                {
                                    *errorPtr = exc.what();
                                    taskPtr->ScheduleOnScriptingThread(scriptThreadHandler);
                                }
                                catch (...)
                                {
                                    *errorPtr = std::string(functionName) + " 执行失败";
                                    taskPtr->ScheduleOnScriptingThread(scriptThreadHandler);
                                } })
                    .detach();
            };

            auto task = Task::Create();
            return task->ScheduleOnMainThread(env, mainThreadHandler);
        }
        catch (const std::exception &exc)
        {
            return RejectedPromise(env, exc.what());
        }
        catch (...)
        {
            return RejectedPromise(env, "参数解析失败");
        }
    }

    addon_value BlurRgba(addon_env env, addon_callback_info info)
    {
        return RunPixelTransform(env, info, PixelTransform::Blur, "blur_rgba");
    }

    addon_value MosaicRgba(addon_env env, addon_callback_info info)
    {
        return RunPixelTransform(env, info, PixelTransform::Mosaic, "mosaic_rgba");
    }

    /* Method invoked when the addon module is being requested by JavaScript
     * This method is invoked on the JavaScript thread.
     */
    addon_value Init(addon_env env, addon_value exports, const addon_apis &addonAPIs)
    {
        addon_status status = addon_ok;
        addon_value fn = nullptr;

        // MyFunction
        {
            status = addonAPIs.uxp_addon_create_function(env, NULL, 0, MyFunction, NULL, &fn);
            if (status != addon_ok)
            {
                addonAPIs.uxp_addon_throw_error(env, NULL, "Unable to wrap native function");
            }

            status = addonAPIs.uxp_addon_set_named_property(env, exports, "my_function", fn);
            if (status != addon_ok)
            {
                addonAPIs.uxp_addon_throw_error(env, NULL, "Unable to populate exports");
            }
        }

        // MyEcho
        {
            status = addonAPIs.uxp_addon_create_function(env, NULL, 0, MyEcho, NULL, &fn);
            if (status != addon_ok)
            {
                addonAPIs.uxp_addon_throw_error(env, NULL, "Unable to wrap native function");
            }

            status = addonAPIs.uxp_addon_set_named_property(env, exports, "my_echo", fn);
            if (status != addon_ok)
            {
                addonAPIs.uxp_addon_throw_error(env, NULL, "Unable to populate exports");
            }
        }

        // MyAsyncEcho
        {
            status = addonAPIs.uxp_addon_create_function(env, NULL, 0, MyAsyncEcho, NULL, &fn);
            if (status != addon_ok)
            {
                addonAPIs.uxp_addon_throw_error(env, NULL, "Unable to wrap native function");
            }

            status = addonAPIs.uxp_addon_set_named_property(env, exports, "my_echo_async", fn);
            if (status != addon_ok)
            {
                addonAPIs.uxp_addon_throw_error(env, NULL, "Unable to populate exports");
            }
        }

        // execSync
        {
            status = addonAPIs.uxp_addon_create_function(env, NULL, 0, ExecSync, NULL, &fn);
            if (status != addon_ok)
            {
                addonAPIs.uxp_addon_throw_error(env, NULL, "Unable to wrap native function");
            }

            status = addonAPIs.uxp_addon_set_named_property(env, exports, "execSync", fn);
            if (status != addon_ok)
            {
                addonAPIs.uxp_addon_throw_error(env, NULL, "Unable to populate exports");
            }
        }

        // exec
        {
            status = addonAPIs.uxp_addon_create_function(env, NULL, 0, Exec, NULL, &fn);
            if (status != addon_ok)
            {
                addonAPIs.uxp_addon_throw_error(env, NULL, "Unable to wrap native function");
            }

            status = addonAPIs.uxp_addon_set_named_property(env, exports, "exec", fn);
            if (status != addon_ok)
            {
                addonAPIs.uxp_addon_throw_error(env, NULL, "Unable to populate exports");
            }
        }

        // detect_faces
        {
            status = addonAPIs.uxp_addon_create_function(env, NULL, 0, DetectFaces, NULL, &fn);
            if (status != addon_ok)
            {
                addonAPIs.uxp_addon_throw_error(env, NULL, "Unable to wrap native function");
            }

            status = addonAPIs.uxp_addon_set_named_property(env, exports, "detect_faces", fn);
            if (status != addon_ok)
            {
                addonAPIs.uxp_addon_throw_error(env, NULL, "Unable to populate exports");
            }
        }

        // probe_file
        {
            status = addonAPIs.uxp_addon_create_function(env, NULL, 0, ProbeFile, NULL, &fn);
            if (status != addon_ok)
            {
                addonAPIs.uxp_addon_throw_error(env, NULL, "Unable to wrap native function");
            }

            status = addonAPIs.uxp_addon_set_named_property(env, exports, "probe_file", fn);
            if (status != addon_ok)
            {
                addonAPIs.uxp_addon_throw_error(env, NULL, "Unable to populate exports");
            }
        }

        // blur_rgba
        {
            status = addonAPIs.uxp_addon_create_function(env, NULL, 0, BlurRgba, NULL, &fn);
            if (status != addon_ok)
            {
                addonAPIs.uxp_addon_throw_error(env, NULL, "Unable to wrap native function");
            }

            status = addonAPIs.uxp_addon_set_named_property(env, exports, "blur_rgba", fn);
            if (status != addon_ok)
            {
                addonAPIs.uxp_addon_throw_error(env, NULL, "Unable to populate exports");
            }
        }

        // mosaic_rgba
        {
            status = addonAPIs.uxp_addon_create_function(env, NULL, 0, MosaicRgba, NULL, &fn);
            if (status != addon_ok)
            {
                addonAPIs.uxp_addon_throw_error(env, NULL, "Unable to wrap native function");
            }

            status = addonAPIs.uxp_addon_set_named_property(env, exports, "mosaic_rgba", fn);
            if (status != addon_ok)
            {
                addonAPIs.uxp_addon_throw_error(env, NULL, "Unable to populate exports");
            }
        }

        return exports;
    }

} // namespace

/*
 * Register initialization routine
 * Invoked by UXP during uxpaddon load.
 */
UXP_ADDON_INIT(Init)

void terminate(addon_env env)
{
    try
    {
    }
    catch (...)
    {
    }
}

/* Register addon termination routine
 * Invoked by UXP during uxpaddon un-load.
 */
UXP_ADDON_TERMINATE(terminate)
