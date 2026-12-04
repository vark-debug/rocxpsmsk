/**
 * Hybrid C++ 人脸检测的数据契约。
 * 本文件只放常量与类型，C++ 侧按此签名实现 detect_faces / probe_file 导出。
 */

/** 送检图像长边上限（像素）：超过该值的文档按比例缩小后再送检 */
export const MAX_DETECT_EDGE = 1280;

/** YuNet 模型在插件目录内的相对路径 */
export const YUNET_MODEL_RELATIVE_PATH =
  "models/face_detection_yunet_2023mar.onnx";

/** 送检像素缓冲：8bit、chunky、RGB 或 RGBA，stride = width * channels */
export interface DetectPixels {
  data: Uint8Array;
  width: number;
  height: number;
  channels: 3 | 4;
}

/** 送检图像坐标系下的人脸框：左上角 + 宽高 + 置信度 */
export interface DetectedFace {
  x: number;
  y: number;
  width: number;
  height: number;
  score: number;
}

/** detect_faces 返回值；width/height 由 C++ 回显，用于校验两端尺寸一致 */
export interface DetectFacesResult {
  faces: DetectedFace[];
  width: number;
  height: number;
}

/** probe_file 返回值：确认 PS 沙箱内 C++ 能否按绝对路径读到文件 */
export interface FileProbeResult {
  readable: boolean;
  size: number;
  message: string;
}

/**
 * addon 导出函数签名：
 * detect_faces(pixels, width, height, channels, scoreThreshold, modelPath)
 * probe_file(path)
 *
 * 刻意使用位置参数并单独传递像素缓冲：对象参数会被 UxpValue 当作 map 逐键展开，
 * 像素数据必须走 typed array 专用通道，不能进入 Value。
 * 失败时 reject 一个字符串错误信息。
 */
export interface FaceDetectAddon {
  detect_faces(
    pixels: Uint8Array,
    width: number,
    height: number,
    channels: 3 | 4,
    scoreThreshold: number,
    modelPath: string,
  ): Promise<DetectFacesResult>;
  probe_file(path: string): FileProbeResult;
}

/**
 * addon 导出函数签名：blur_rgba(pixels, width, height, channels, radius)
 *
 * 返回同尺寸 Uint8Array（8bit chunky，通道数不变）。C++ 侧用 OpenCV 高斯模糊，
 * 内部并行，比 JS 逐像素滑窗快一个量级。失败时 reject 一个字符串错误信息。
 */
export interface BlurAddon {
  blur_rgba(
    pixels: Uint8Array,
    width: number,
    height: number,
    channels: 3 | 4,
    radius: number,
  ): Promise<Uint8Array>;
  /**
   * 像素马赛克：按 blockSize 做块内取均值，返回同尺寸缓冲。
   * 与 blur_rgba 共用同一套线程与返回约定。
   */
  mosaic_rgba(
    pixels: Uint8Array,
    width: number,
    height: number,
    channels: 3 | 4,
    blockSize: number,
  ): Promise<Uint8Array>;
}
