import { hybridPlugin } from "../../globals";
import { detectFaces, resolveModelPath } from "./detect";

export interface HybridChannelReport {
  passed: boolean;
  lines: string[];
}

/**
 * S3 自检：模型路径可读（PS 沙箱内 fopen） / 推理可跑通 / 单次耗时。
 * 正确性由独立 CLI harness 与 Python 参考实现对齐，这里只验证插件内链路。
 */
export const runYuNetSelfTest = async (): Promise<HybridChannelReport> => {
  const lines: string[] = [];
  let passed = true;

  const expect = (condition: boolean, message: string) => {
    passed = passed && condition;
    lines.push(`${condition ? "PASS" : "FAIL"} ${message}`);
  };

  // 1) 模型路径：JS 拿到绝对路径，C++ 在同一路径上 fopen
  let modelPath = "";
  try {
    modelPath = await resolveModelPath();
    lines.push(`INFO 模型路径 ${modelPath}`);
    const addon = await hybridPlugin();
    const probe = addon.probe_file(modelPath);
    expect(
      probe.readable && probe.size > 0,
      `C++ 读取模型 ${probe.size} 字节（${probe.message}）`,
    );
  } catch (error) {
    expect(false, `模型路径不可读：${String(error)}`);
  }

  // 2) 推理链路：合成图，只验证能跑通并有耗时数据
  const width = 640;
  const height = 480;
  const pixels = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 3;
      pixels[offset] = (x * 255) / width;
      pixels[offset + 1] = (y * 255) / height;
      pixels[offset + 2] = ((x + y) * 255) / (width + height);
    }
  }

  const timings: number[] = [];
  try {
    for (let index = 0; index < 3; index++) {
      const started = Date.now();
      const result = await detectFaces(pixels, width, height, 3, 0.9);
      timings.push(Date.now() - started);
      expect(
        result.width === width && result.height === height,
        `回显尺寸 ${result.width}x${result.height}，检出 ${result.faces.length} 张`,
      );
    }
  } catch (error) {
    expect(false, `推理失败：${String(error)}`);
  }

  if (timings.length > 0) {
    const total = timings.reduce((sum, value) => sum + value, 0);
    lines.push(
      `INFO 单次耗时 ${timings.join(" / ")}ms，平均 ${Math.round(total / timings.length)}ms`,
    );
  }

  // 3) 非法入参仍然只能 reject
  const addon = await hybridPlugin();
  try {
    // @ts-expect-error 故意传错误类型
    await addon.detect_faces("not pixels", 1, 1, 3, 0.5, modelPath);
    expect(false, "字符串像素未报错");
  } catch (error) {
    lines.push(`PASS 字符串像素被拒绝：${String(error)}`);
  }

  return { passed, lines };
};
