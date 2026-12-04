import { hybridPlugin, photoshop } from "../../globals";
import type { DetectedFace } from "./contract";
import { MOSAIC_BASE_LAYER_NAME } from "./layers";
import { findMaskLayer, scanDocumentFaces } from "./scan";

/** 三种效果各自的结果层名称；重复执行时先删旧层，避免叠加 */
export const MOSAIC_BLUR_LAYER_NAME = "MOSAIC_BLUR";
export const MOSAIC_PIXEL_LAYER_NAME = "MOSAIC_PIXEL";
export const MOSAIC_FRAME_LAYER_NAME = "MOSAIC_FRAME";

const RESULT_LAYER_NAMES = [
  MOSAIC_BLUR_LAYER_NAME,
  MOSAIC_PIXEL_LAYER_NAME,
  MOSAIC_FRAME_LAYER_NAME,
];

/** 效果类型：高斯模糊 / 像素马赛克 / 正方形白框 */
export type MosaicEffect = "blur" | "mosaic" | "frame";

const HISTORY_NAMES: Record<MosaicEffect, string> = {
  blur: "一键马赛克：人脸模糊",
  mosaic: "一键马赛克：像素马赛克",
  frame: "一键马赛克：正方形白框",
};

/** ---------------- 调试日志（面板可复制，同时输出到 UDT Console） ---------------- */

const LOG_LIMIT = 400;
const logLines: string[] = [];
let runStartedAt = 0;

/** 每行日志都带相对本次执行的毫秒时间戳，便于和弹窗出现的时刻对齐 */
const stamp = () => `+${Date.now() - runStartedAt}ms`;

const safeJson = (value: unknown): string => {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? String(value) : text;
  } catch {
    return String(value);
  }
};

/** PS 抛出的错误除了 message 还有 number / result 等字段，全部捞出来 */
const errorDetail = (error: unknown): Record<string, unknown> => {
  if (error instanceof Error) {
    const extra = error as unknown as Record<string, unknown>;
    return {
      name: error.name,
      message: error.message,
      number: extra.number,
      result: extra.result,
      descriptor: extra.descriptor,
      stack: error.stack,
    };
  }
  return { value: error };
};

const appendLog = (line: string) => {
  logLines.push(line);
  if (logLines.length > LOG_LIMIT) {
    logLines.splice(0, logLines.length - LOG_LIMIT);
  }
};

const logStep = (step: string, detail?: unknown) => {
  const text = detail === undefined ? step : `${step} ${safeJson(detail)}`;
  appendLog(`INFO  [${stamp()}] ${text}`);
  if (detail === undefined) console.log(`[MOSAIC][${stamp()}] ${text}`);
  else console.log(`[MOSAIC][${stamp()}] ${step}`, detail);
};

const logFailure = (step: string, error: unknown, extra?: unknown) => {
  appendLog(
    `ERROR [${stamp()}] ${step} 失败 ${safeJson({ ...errorDetail(error), extra })}`,
  );
  console.error(`[MOSAIC][${stamp()}] ${step} 失败`, error, extra ?? "");
};

/** 分段计时：重在同一次执行内对比各阶段开销，辅助性能优化 */
const timings: Record<string, number> = {};

const markTiming = (key: string, ms: number) => {
  timings[key] = ms;
};

const timed = async <T>(key: string, run: () => Promise<T>): Promise<T> => {
  const startedAt = Date.now();
  try {
    return await run();
  } finally {
    timings[key] = Date.now() - startedAt;
  }
};

/** 面板读取本次执行的日志 */
export const getMosaicLog = () => logLines.join("\n");

/** 每次执行前清空，只保留最近一次 */
export const resetMosaicLog = () => {
  logLines.length = 0;
  runStartedAt = Date.now();
  for (const key of Object.keys(timings)) delete timings[key];
};

type Bounds = { left: number; top: number; right: number; bottom: number };
type PsDocument = typeof photoshop.app.activeDocument;

export interface ApplyMosaicOptions {
  /** 效果类型，默认 blur */
  effect?: MosaicEffect;
  /** 高斯模糊半径（文档像素），默认 50，夹在 1~100 */
  radius?: number;
  /** 区域扩展像素：正数扩展、负数收缩，默认 50，夹在 -100~100 */
  expand?: number;
  /** 像素马赛克块大小（文档像素），默认 50，夹在 4~64 */
  blockSize?: number;
  /** 实心色块颜色，支持 #RGB / #RRGGBB，默认 #FFFFFF；非法值回退白 */
  color?: string;
  /** 置信度下限，默认 0.6 */
  minScore?: number;
  /** 文档像素下限，默认 12 */
  minFacePixels?: number;
}

export interface ApplyMosaicResult {
  applied: boolean;
  effect: MosaicEffect;
  faces: number;
  radius: number;
  expand: number;
  blockSize: number;
  /** 实际使用的色块颜色（非法输入回退 #FFFFFF） */
  color: string;
  layerName?: string;
  /** mask = 结果层 + 图层蒙版；pixels = 像素级合成兜底；overlay = 透明层直接填充色块 */
  mode?: "mask" | "pixels" | "overlay";
  /** 走兜底时的原因，便于定位 */
  fallbackReason?: string;
}

interface Ellipse {
  centerX: number;
  centerY: number;
  radiusX: number;
  radiusY: number;
  feather: number;
}

interface MaskBuffer {
  width: number;
  height: number;
  data: Uint8Array;
  /** 非零像素数：生成时顺手统计，避免写入前再全量扫描一遍 */
  nonZero: number;
}

const describeError = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** 给每一步套上标签，失败时能直接看出是哪一步 */
const withStep = async <T>(label: string, run: () => Promise<T>): Promise<T> => {
  logStep(`${label} 开始`);
  try {
    const result = await run();
    logStep(`${label} 完成`);
    return result;
  } catch (error) {
    logFailure(label, error);
    throw new Error(`${label}失败：${describeError(error)}`);
  }
};

/** 删除本插件产出的结果层（开头清理旧结果、失败时兜底清理共用） */
const removeResultLayers = (doc: PsDocument) => {
  for (const layer of Array.from(doc.layers)) {
    if (!RESULT_LAYER_NAMES.includes(layer.name)) continue;
    try {
      layer.delete();
    } catch {
      // 图层可能已被用户删除
    }
  }
};

/** 按 id 重新解析图层：跨步骤保留的 DOM 引用在滤镜/转智能对象后会失效 */
const resolveLayer = (doc: PsDocument, layerId: number) => {
  const layer = Array.from(doc.layers).find((item) => item.id === layerId);
  if (!layer) throw new Error("结果图层已失效");
  return layer;
};

/** 复制底图到其上方，返回图层 id */
const createResultLayerCopyId = async (
  doc: PsDocument,
  layerName: string,
): Promise<number> => {
  const maskLayer = findMaskLayer(doc);
  logStep("复制底图", {
    sourceLayer: maskLayer.name,
    sourceId: maskLayer.id,
    layerName,
    boundsNoEffects: {
      left: maskLayer.boundsNoEffects.left,
      top: maskLayer.boundsNoEffects.top,
      right: maskLayer.boundsNoEffects.right,
      bottom: maskLayer.boundsNoEffects.bottom,
    },
  });
  const copy = await maskLayer.duplicate(
    maskLayer,
    photoshop.constants.ElementPlacement.PLACEBEFORE,
    layerName,
  );
  if (!copy) throw new Error("duplicate 返回空");
  logStep("复制底图结果", { copyId: copy.id, copyName: copy.name });
  return copy.id;
};

interface TransformedRegion {
  left: number;
  top: number;
  width: number;
  height: number;
  channels: number;
  original: Uint8Array;
  transformed: Uint8Array;
}

/** 区域像素变换：高斯模糊或像素马赛克，都在 C++ 里算 */
type RegionTransform = (
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: number,
) => Promise<Uint8Array>;

/**
 * 取区域像素并交给 C++ 变换。
 * 整层一次读、一次写，避免同一次操作里多次整层读写；
 * 返回的缓冲不再做多余拷贝（raw 已是 Uint8Array 时直接复用）。
 */
const readAndTransformRegion = async (
  doc: PsDocument,
  layerId: number,
  region: Bounds,
  transform: RegionTransform,
  label: string,
): Promise<TransformedRegion> => {
  const startedAt = Date.now();
  logStep("取像素", { layerId, region, transform: label });

  const pixelResult = await photoshop.imaging.getPixels({
    documentID: doc.id,
    layerID: layerId,
    sourceBounds: region,
    componentSize: 8,
    colorSpace: "RGB",
    applyAlpha: true,
  });

  try {
    const raw = await pixelResult.imageData.getData({ chunky: true });
    const width = pixelResult.imageData.width;
    const height = pixelResult.imageData.height;
    const channels = pixelResult.imageData.components === 4 ? 4 : 3;
    // 已是 Uint8Array 时直接复用，省掉一次整层内存拷贝
    const original =
      raw instanceof Uint8Array
        ? raw
        : new Uint8Array(raw as unknown as ArrayLike<number>);
    const readMs = Date.now() - startedAt;
    markTiming("getPixels", readMs);
    logStep("取像素完成", {
      width,
      height,
      channels,
      bytes: original.length,
      ms: readMs,
    });

    const transformStartedAt = Date.now();
    const transformedRaw = await transform(original, width, height, channels);
    const transformed =
      transformedRaw instanceof Uint8Array
        ? transformedRaw
        : new Uint8Array(transformedRaw as unknown as ArrayLike<number>);
    const transformMs = Date.now() - transformStartedAt;
    markTiming("transform", transformMs);
    logStep("C++ 处理完成", {
      transform: label,
      bytes: transformed.length,
      ms: transformMs,
    });

    return {
      left: pixelResult.sourceBounds.left,
      top: pixelResult.sourceBounds.top,
      width,
      height,
      channels,
      original,
      transformed,
    };
  } finally {
    await pixelResult.imageData.dispose();
  }
};

/** 把一块像素写回图层 */
const writePixels = async (
  doc: PsDocument,
  layerId: number,
  left: number,
  top: number,
  width: number,
  height: number,
  channels: number,
  pixels: Uint8Array,
) => {
  const imageData = await photoshop.imaging.createImageDataFromBuffer(pixels, {
    width,
    height,
    components: channels,
    chunky: true,
    colorSpace: "RGB",
  });
  try {
    const startedAt = Date.now();
    await photoshop.imaging.putPixels({
      documentID: doc.id,
      layerID: layerId,
      imageData,
      targetBounds: { left, top, width, height },
    });
    const writeMs = Date.now() - startedAt;
    markTiming("putPixels", writeMs);
    logStep("写回完成", { width, height, ms: writeMs });
  } finally {
    await imageData.dispose();
  }
};

/** 把一块像素写回图层（区域坐标来自 getPixels 的 sourceBounds） */
const writeRegion = async (
  doc: PsDocument,
  layerId: number,
  region: TransformedRegion,
  pixels: Uint8Array,
) => {
  await writePixels(
    doc,
    layerId,
    region.left,
    region.top,
    region.width,
    region.height,
    region.channels,
    pixels,
  );
};

/** 主路径：区域取像素 -> C++ 变换 -> 区域写回 */
const transformLayerRegion = async (
  doc: PsDocument,
  layerId: number,
  region: Bounds,
  transform: RegionTransform,
  label: string,
) => {
  resolveLayer(doc, layerId);
  const data = await readAndTransformRegion(doc, layerId, region, transform, label);
  await writeRegion(doc, layerId, data, data.transformed);
};

/**
 * 椭圆蒙版参数。
 * 羽化宽度：基础值 = 框短边 × 15%（至少 3px），并保证不小于效果尺度（模糊半径 / 马赛克块大小），
 * 否则过渡带窄于效果本身的模糊尺度，视觉上会出现「内部糊、边界突然断开」的硬边。
 * 上限取短半轴的 60%，保证椭圆中心仍有一块完全不透明的区域。
 */
const buildEllipses = (
  faces: DetectedFace[],
  expand: number,
  featherFloor = 0,
): Ellipse[] =>
  faces
    .map((face) => {
      const radiusX = Math.max(1, face.width / 2 + expand);
      const radiusY = Math.max(1, face.height / 2 + expand);
      const shortSide = Math.min(face.width, face.height);
      const base = Math.max(3, shortSide * 0.15);
      const wanted = Math.max(base, featherFloor);
      const maxFeather = Math.max(3, Math.min(radiusX, radiusY) * 0.6);
      return {
        centerX: face.x + face.width / 2,
        centerY: face.y + face.height / 2,
        radiusX,
        radiusY,
        feather: Math.min(wanted, maxFeather),
      };
    })
    .filter((ellipse) => ellipse.radiusX >= 1 && ellipse.radiusY >= 1);

const ellipseAlpha = (
  ellipse: Ellipse,
  x: number,
  y: number,
): number => {
  // 用像素中心的浮点归一化距离，不做任何整数阈值化
  const dx = (x + 0.5 - ellipse.centerX) / ellipse.radiusX;
  const dy = (y + 0.5 - ellipse.centerY) / ellipse.radiusY;
  const distance = Math.sqrt(dx * dx + dy * dy);
  if (distance >= 1) return 0;

  const inner = Math.max(
    0,
    Math.min(
      0.95,
      1 - ellipse.feather / Math.min(ellipse.radiusX, ellipse.radiusY),
    ),
  );
  if (distance <= inner) return 255;

  // smoothstep：两端导数为 0，避免线性渐变在起点/终点出现可见折点
  const t = (1 - distance) / (1 - inner);
  return Math.round(255 * t * t * (3 - 2 * t));
};

/** 所有椭圆外接框的联合区域（可外扩 margin），再夹到图层范围内 */
const unionRegion = (
  ellipses: Ellipse[],
  bounds: Bounds,
  margin: number,
): Bounds | null => {
  const rects = ellipses
    .map((ellipse) => ({
      left: Math.max(bounds.left, Math.floor(ellipse.centerX - ellipse.radiusX - margin)),
      top: Math.max(bounds.top, Math.floor(ellipse.centerY - ellipse.radiusY - margin)),
      right: Math.min(bounds.right, Math.ceil(ellipse.centerX + ellipse.radiusX + margin)),
      bottom: Math.min(bounds.bottom, Math.ceil(ellipse.centerY + ellipse.radiusY + margin)),
    }))
    .filter((rect) => rect.right > rect.left && rect.bottom > rect.top);
  if (!rects.length) return null;

  return rects.reduce(
    (acc, rect) => ({
      left: Math.min(acc.left, rect.left),
      top: Math.min(acc.top, rect.top),
      right: Math.max(acc.right, rect.right),
      bottom: Math.max(acc.bottom, rect.bottom),
    }),
    { ...rects[0] },
  );
};

/** 把各椭圆羽化 alpha（0~255）画进与区域等大的缓冲，重叠处取最大值 */
const buildAlphaOverlay = (
  ellipses: Ellipse[],
  region: Bounds,
  width: number,
  height: number,
): { data: Uint8Array; nonZero: number } => {
  const alphaMap = new Uint8Array(width * height);
  let nonZero = 0;

  for (const ellipse of ellipses) {
    const startX = Math.max(region.left, Math.floor(ellipse.centerX - ellipse.radiusX));
    const endX = Math.min(region.right, Math.ceil(ellipse.centerX + ellipse.radiusX));
    const startY = Math.max(region.top, Math.floor(ellipse.centerY - ellipse.radiusY));
    const endY = Math.min(region.bottom, Math.ceil(ellipse.centerY + ellipse.radiusY));

    for (let y = startY; y < endY; y++) {
      const rowOffset = (y - region.top) * width;
      for (let x = startX; x < endX; x++) {
        const alpha = ellipseAlpha(ellipse, x, y);
        if (alpha === 0) continue;
        const index = rowOffset + (x - region.left);
        const previous = alphaMap[index];
        if (alpha > previous) {
          alphaMap[index] = alpha;
          if (previous === 0) nonZero++;
        }
      }
    }
  }

  return { data: alphaMap, nonZero };
};

/**
 * 椭圆 + 羽化灰度蒙版（255 可见 / 0 隐藏）。
 * 缓冲必须按**文档尺寸**整层生成：图层蒙版在 PS 里始终是文档尺寸，
 * 若按图层 bounds 生成，bounds 小于画布时内容会整体偏移、并在 bounds 边缘
 * 突然截断成一条竖/横向断层。椭圆坐标本来就是文档坐标，这里 region 从 (0,0) 起。
 * 未绘制区域保持 0（配合"隐藏全部"的蒙版即不可见）。
 */
const buildLayerMask = (
  ellipses: Ellipse[],
  documentWidth: number,
  documentHeight: number,
  layerBounds: Bounds,
): MaskBuffer => {
  const width = Math.round(documentWidth);
  const height = Math.round(documentHeight);
  if (width <= 0 || height <= 0) {
    throw new Error("文档没有有效尺寸");
  }

  const region: Bounds = {
    left: 0,
    top: 0,
    right: width,
    bottom: height,
  };

  const startedAt = Date.now();
  const { data, nonZero } = buildAlphaOverlay(ellipses, region, width, height);
  const maskBuildMs = Date.now() - startedAt;
  markTiming("maskBuild", maskBuildMs);
  logStep("蒙版生成完成", {
    width,
    height,
    bytes: data.length,
    layerBounds,
    ellipses: ellipses.length,
    feathers: ellipses.map((ellipse) => Math.round(ellipse.feather)),
    nonZeroPixels: nonZero,
    ms: maskBuildMs,
  });
  if (nonZero === 0) {
    throw new Error("椭圆蒙版为空，请检查区域扩展值");
  }
  return { width, height, data, nonZero };
};

/**
 * 建蒙版能力探测结果：同一个插件会话里失败一次后就记住，之后直接走兜底，
 * 避免每次都触发 PS 的原生错误对话框。
 */
let maskCapability: "unknown" | "ok" | "unavailable" = "unknown";

const MASK_UNAVAILABLE_REASON =
  "当前 PS 版本无法用脚本新建图层蒙版（此前探测失败）";

/**
 * 显式新建"隐藏全部"的图层蒙版（batchPlay 兜底路径）。
 * - 先 slct 选中目标图层，再发 Mk，且通道引用用完整的 "channel"；
 * - 只尝试一次：失败就记录返回的 result 号并抛错，绝不再连环尝试；
 * - 失败后本会话标记不可用，后续直接走像素合成，原生弹窗最多一次。
 */
const createHiddenMask = async (doc: PsDocument, layerId: number) => {
  if (maskCapability === "unavailable") {
    throw new Error(MASK_UNAVAILABLE_REASON);
  }

  const layer = resolveLayer(doc, layerId);
  const descriptors = [
    {
      _obj: "slct",
      _target: [{ _ref: "layer", _id: layer.id }],
      makeVisible: false,
    },
    {
      _obj: "Mk ",
      _target: [{ _ref: "channel", _property: "channel" }],
      using: { _enum: "UsrM", _value: "HdAl" },
    },
  ];

  logStep("显式建蒙版 batchPlay 发出", { layerId: layer.id, descriptors });

  try {
    const results = await photoshop.action.batchPlay(descriptors, {});
    // batchPlay 可能不抛错、只返回 error 描述符，必须显式检查
    const errorResult = Array.isArray(results)
      ? results.find(
          (item) => item && (item as { _obj?: string })._obj === "error",
        )
      : undefined;
    if (errorResult) {
      const code = (errorResult as { result?: number }).result;
      throw new Error(
        `batchPlay 返回错误描述符：${safeJson(errorResult)}（result=${String(code)}）`,
      );
    }
    maskCapability = "ok";
    logStep("显式建蒙版 batchPlay 返回", { capability: maskCapability, results });
  } catch (error) {
    maskCapability = "unavailable";
    logFailure("显式建蒙版 batchPlay", error, {
      descriptors,
      result: (error as { result?: number }).result,
    });
    throw error;
  }
};

/** 删除临时合成层 MASK_SRC；只在成功产出结果后调用 */
const removeMaskSourceLayer = (doc: PsDocument) => {
  const baseLayer = Array.from(doc.layers).find(
    (item) => item.name === MOSAIC_BASE_LAYER_NAME,
  );
  if (baseLayer) {
    baseLayer.delete();
    logStep("清理 MASK_SRC", { removedId: baseLayer.id });
  } else {
    logStep("清理 MASK_SRC", { removed: false, reason: "图层不存在" });
  }
};

/** 把灰度蒙版写进图层蒙版（图层按 id 重新解析，避免 Unknown layer） */
const putMask = async (
  doc: PsDocument,
  layerId: number,
  mask: MaskBuffer,
) => {
  const layer = resolveLayer(doc, layerId);
  const imageData = await photoshop.imaging.createImageDataFromBuffer(mask.data, {
    width: mask.width,
    height: mask.height,
    components: 1,
    chunky: true,
    colorSpace: "Grayscale",
    colorProfile: "Gray Gamma 2.2",
  });

  logStep("写蒙版参数", {
    layerId: layer.id,
    buffer: { width: mask.width, height: mask.height, bytes: mask.data.length },
    nonZeroPixels: mask.nonZero,
    targetBounds: "整层（未传，replace: true）",
  });

  try {
    // 不传 targetBounds：蒙版与图层像素尺寸一致，默认写满整层，
    // 避免 targetBounds 的坐标系解释差异导致只写入一条窄带。
    const startedAt = Date.now();
    await photoshop.imaging.putLayerMask({
      documentID: doc.id,
      layerID: layer.id,
      imageData,
      replace: true,
    });
    const maskWriteMs = Date.now() - startedAt;
    markTiming("maskWrite", maskWriteMs);
    logStep("putLayerMask 返回", { ms: maskWriteMs });
  } finally {
    await imageData.dispose();
  }
};

/** 读回图层蒙版，确认它确实存在且有尺寸 */
const verifyLayerMask = async (doc: PsDocument, layerId: number) => {
  const result = await photoshop.imaging.getLayerMask({
    documentID: doc.id,
    layerID: layerId,
  });
  try {
    logStep("验证蒙版存在", {
      layerId,
      width: result.imageData.width,
      height: result.imageData.height,
      sourceBounds: result.sourceBounds,
    });
  } finally {
    await result.imageData.dispose();
  }
};

/**
 * 应用蒙版：优先直接 putLayerMask（实测 PS 会在无蒙版的图层上自动创建蒙版，
 * 这条路径完全不经过 batchPlay，也就不会弹「命令不可用」）；
 * 只有当直接写入失败时，才按 slct + Mk 显式新建一次蒙版。
 */
const applyLayerMask = async (
  doc: PsDocument,
  layerId: number,
  mask: MaskBuffer,
): Promise<"direct" | "created"> => {
  try {
    await putMask(doc, layerId, mask);
    await verifyLayerMask(doc, layerId);
    logStep("蒙版路径", { path: "direct", 说明: "putLayerMask 直接创建并写入" });
    return "direct";
  } catch (error) {
    logStep("直接写入蒙版失败，转显式建蒙版", {
      reason: describeError(error),
    });
  }

  await createHiddenMask(doc, layerId);
  await verifyLayerMask(doc, layerId);
  await putMask(doc, layerId, mask);
  await verifyLayerMask(doc, layerId);
  logStep("蒙版路径", { path: "created", 说明: "batchPlay 新建后写入" });
  return "created";
};

/**
 * 兜底：完全在像素层上合成"只处理人脸区域"。
 * 区域取像素 → C++ 变换 → 按椭圆羽化 alpha 与原图混合 → 一次 putPixels 写回。
 * 不建蒙版，因此不依赖 batchPlay 的蒙版描述符。
 */
const composeTransformedLayer = async (
  doc: PsDocument,
  layerId: number,
  ellipses: Ellipse[],
  bounds: Bounds,
  region: Bounds,
  transform: RegionTransform,
  label: string,
) => {
  logStep("像素兜底区域", { layerId, region, bounds, transform: label });

  const data = await readAndTransformRegion(doc, layerId, region, transform, label);
  const { width, height, channels, original } = data;
  const transformed = data.transformed;
  if (original.length !== width * height * channels) {
    throw new Error("像素长度与尺寸不匹配");
  }

  const actualRegion: Bounds = {
    left: data.left,
    top: data.top,
    right: data.left + width,
    bottom: data.top + height,
  };
  const { data: alphaMap } = buildAlphaOverlay(ellipses, actualRegion, width, height);

  // 以原图打底：椭圆之外 alpha=0，写回时逐字节等于原图
  const composed = new Uint8Array(original);
  for (let y = 0; y < height; y++) {
    const rowOffset = y * width;
    for (let x = 0; x < width; x++) {
      const alpha = alphaMap[rowOffset + x];
      if (alpha === 0) continue;
      const pixelOffset = (rowOffset + x) * channels;
      for (let c = 0; c < channels; c++) {
        const index = pixelOffset + c;
        composed[index] = Math.round(
          (original[index] * (255 - alpha) + transformed[index] * alpha) / 255,
        );
      }
    }
  }

  logStep("像素兜底合成完成", { width, height, channels });
  await writeRegion(doc, layerId, data, composed);
};

const DEFAULT_FILL_COLOR = "#FFFFFF";

interface RgbColor {
  r: number;
  g: number;
  b: number;
}

/** 解析 #RGB / #RRGGBB；非法返回 null */
const parseHexColor = (value: string): RgbColor | null => {
  const text = value.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(text)) {
    return {
      r: parseInt(`${text[0]}${text[0]}`, 16),
      g: parseInt(`${text[1]}${text[1]}`, 16),
      b: parseInt(`${text[2]}${text[2]}`, 16),
    };
  }
  if (/^[0-9a-fA-F]{6}$/.test(text)) {
    return {
      r: parseInt(text.slice(0, 2), 16),
      g: parseInt(text.slice(2, 4), 16),
      b: parseInt(text.slice(4, 6), 16),
    };
  }
  return null;
};

/**
 * 生成整层纯色缓冲：先构造一行模板，再按行 TypedArray.set 批量复制。
 * 逐像素写整层（千万级）在 UXP 里偏慢，按行复制走的是原生内存拷贝。
 */
const buildSolidPixels = (
  width: number,
  height: number,
  channels: number,
  color: RgbColor,
) => {
  const rowLength = width * channels;
  const row = new Uint8Array(rowLength);
  for (let x = 0; x < width; x++) {
    const offset = x * channels;
    row[offset] = color.r;
    row[offset + 1] = color.g;
    row[offset + 2] = color.b;
    if (channels === 4) row[offset + 3] = 255;
  }

  const data = new Uint8Array(rowLength * height);
  for (let y = 0; y < height; y++) {
    data.set(row, y * rowLength);
  }
  return data;
};

/**
 * 实心色块不需要读原像素：直接按区域尺寸生成纯色缓冲写回，
 * 比「整层 getPixels + 生成 + 写回」少一次整层读取。
 */
const fillLayerRegion = async (
  doc: PsDocument,
  layerId: number,
  region: Bounds,
  color: RgbColor,
) => {
  const width = region.right - region.left;
  const height = region.bottom - region.top;
  const channels = 3;
  const startedAt = Date.now();
  const pixels = buildSolidPixels(width, height, channels, color);
  const transformMs = Date.now() - startedAt;
  markTiming("transform", transformMs);
  logStep("生成纯色缓冲", {
    width,
    height,
    channels,
    bytes: pixels.length,
    ms: transformMs,
  });
  await writePixels(doc, layerId, region.left, region.top, width, height, channels, pixels);
};

/**
 * 一键马赛克：三种效果共用同一条链路。
 * 复制 MASK_SRC → 整层像素处理（模糊 / 像素化 / 纯色）→ 整层椭圆羽化蒙版 → 清理 MASK_SRC → 单步历史。
 * 结果层内容做满整张图，最终可见范围完全由蒙版决定，漏检时可直接用画笔补蒙版。
 */
export const applyMosaicEffect = async (
  options: ApplyMosaicOptions = {},
): Promise<ApplyMosaicResult> => {
  if (!photoshop.app.documents.length) {
    throw new Error("请先打开一个 Photoshop 文档");
  }

  const effect: MosaicEffect = options.effect ?? "blur";
  const radius = Math.min(100, Math.max(1, Math.round(options.radius ?? 50)));
  const expand = Math.round(options.expand ?? 50);
  const blockSize = Math.min(64, Math.max(4, Math.round(options.blockSize ?? 50)));
  // 非法颜色回退白，并在结果里回传实际使用的颜色供面板提示
  const parsedColor = parseHexColor(options.color ?? DEFAULT_FILL_COLOR);
  const fillColor = parsedColor ?? { r: 255, g: 255, b: 255 };
  const fillColorHex = parsedColor
    ? `#${[fillColor.r, fillColor.g, fillColor.b]
        .map((channel) => channel.toString(16).padStart(2, "0"))
        .join("")
        .toUpperCase()}`
    : DEFAULT_FILL_COLOR;
  const historyName = HISTORY_NAMES[effect];

  resetMosaicLog();
  logStep("开始执行", {
    effect,
    radius,
    expand,
    blockSize,
    color: fillColorHex,
    colorFallback: parsedColor ? undefined : options.color,
    maskCapability,
    document: photoshop.app.activeDocument.title,
  });

  // 先检测；无脸直接返回，不建层、不建蒙版
  const scan = await scanDocumentFaces({
    minScore: options.minScore,
    minFacePixels: options.minFacePixels,
  });
  if (!scan.faces.length) {
    return {
      applied: false,
      effect,
      faces: 0,
      radius,
      expand,
      blockSize,
      color: fillColorHex,
    };
  }

  const doc = photoshop.app.activeDocument;
  const rawBounds = findMaskLayer(doc).boundsNoEffects;
  const bounds: Bounds = {
    left: Math.round(rawBounds.left),
    top: Math.round(rawBounds.top),
    right: Math.round(rawBounds.right),
    bottom: Math.round(rawBounds.bottom),
  };

  logStep("检测结果", { effect, faces: scan.faces, expand });

  // ---- 三种效果统一：复制底图 → 整层像素处理 → 整层椭圆羽化蒙版 ----
  // 羽化下限跟随效果尺度：模糊取半径，马赛克取块大小，色块用基础值
  const featherFloor =
    effect === "blur" ? radius : effect === "mosaic" ? blockSize : 0;
  const ellipses = buildEllipses(scan.faces, expand, featherFloor);
  if (!ellipses.length) {
    return {
      applied: false,
      effect,
      faces: 0,
      radius,
      expand,
      blockSize,
      color: fillColorHex,
    };
  }
  logStep("蒙版椭圆", {
    featherFloor,
    feathers: ellipses.map((ellipse) => Math.round(ellipse.feather)),
    radii: ellipses.map((ellipse) => [
      Math.round(ellipse.radiusX),
      Math.round(ellipse.radiusY),
    ]),
  });

  const addon = await hybridPlugin();
  const layerName =
    effect === "mosaic"
      ? MOSAIC_PIXEL_LAYER_NAME
      : effect === "frame"
        ? MOSAIC_FRAME_LAYER_NAME
        : MOSAIC_BLUR_LAYER_NAME;
  const label =
    effect === "mosaic"
      ? "像素马赛克"
      : effect === "frame"
        ? "实心色块"
        : "高斯模糊";

  // 整层处理：画面内容做满整张图，可见范围完全由蒙版控制，
  // 这样漏检时用户可以直接用画笔涂蒙版补上。
  const region: Bounds = bounds;
  const regionWidth = region.right - region.left;
  const regionHeight = region.bottom - region.top;
  logStep("处理区域（整层）", {
    effect,
    region,
    width: regionWidth,
    height: regionHeight,
    bytes: regionWidth * regionHeight * 3,
  });

  const transform: RegionTransform =
    effect === "frame"
      ? (_pixels, width, height, channels) =>
          Promise.resolve(buildSolidPixels(width, height, channels, fillColor))
      : effect === "mosaic"
        ? (pixels, width, height, channels) =>
            addon.mosaic_rgba(
              pixels,
              width,
              height,
              channels === 4 ? 4 : 3,
              blockSize,
            )
        : (pixels, width, height, channels) =>
            addon.blur_rgba(
              pixels,
              width,
              height,
              channels === 4 ? 4 : 3,
              radius,
            );

  const outcome = await photoshop.core.executeAsModal(
    async (executionContext) => {
      const { hostControl } = executionContext;

      logStep("suspendHistory 前");
      const suspension = await hostControl.suspendHistory({
        documentID: doc.id,
        name: historyName,
      });
      logStep("suspendHistory 返回", { suspension });

      try {
        removeResultLayers(doc);

        let mode: "mask" | "pixels" = "mask";
        let fallbackReason: string | undefined;

        try {
          // 已知建不了蒙版时直接走兜底，不做无谓的复制与处理
          if (maskCapability === "unavailable") {
            throw new Error(MASK_UNAVAILABLE_REASON);
          }

          const layerId = await withStep("① 复制底图图层", () =>
            createResultLayerCopyId(doc, layerName),
          );
          // 先对整层未处理像素做效果，再写蒙版：羽化完全由蒙版承担
          await withStep(`② 整层${label}`, () =>
            effect === "frame"
              ? fillLayerRegion(doc, layerId, region, fillColor)
              : transformLayerRegion(doc, layerId, region, transform, label),
          );
          await withStep("③ 写入椭圆羽化蒙版", () =>
            applyLayerMask(
              doc,
              layerId,
              buildLayerMask(ellipses, doc.width, doc.height, bounds),
            ),
          );
        } catch (error) {
          fallbackReason = describeError(error);
          mode = "pixels";
          logStep("主路径失败，转像素兜底", {
            reason: fallbackReason,
            maskCapability,
          });

          // 半成品清理掉，重新复制一层做像素级合成
          removeResultLayers(doc);
          const layerId = await withStep("重建结果图层", () =>
            createResultLayerCopyId(doc, layerName),
          );
          await withStep(`像素级${label}与羽化合成`, () =>
            composeTransformedLayer(
              doc,
              layerId,
              ellipses,
              bounds,
              region,
              transform,
              label,
            ),
          );
        }

        // 只有成功产出结果才清理临时合成层；失败路径保留 MASK_SRC 以便直接重试
        await withStep("清理临时合成层", async () =>
          removeMaskSourceLayer(doc),
        );

        logStep("resumeHistory 前", { commit: true });
        await hostControl.resumeHistory({
          ...suspension,
          finalName: historyName,
        });
        logStep("resumeHistory 返回", { commit: true });

        logStep("执行完成", { effect, mode, fallbackReason });
        // 分段耗时汇总：同一行日志内直接对比各阶段开销，便于优化前后对照
        const totalMs = Date.now() - runStartedAt;
        markTiming("total", totalMs);
        logStep("耗时汇总（ms）", {
          total: totalMs,
          getPixels: timings.getPixels ?? 0,
          transform: timings.transform ?? 0,
          putPixels: timings.putPixels ?? 0,
          maskBuild: timings.maskBuild ?? 0,
          maskWrite: timings.maskWrite ?? 0,
          other: totalMs -
            (timings.getPixels ?? 0) -
            (timings.transform ?? 0) -
            (timings.putPixels ?? 0) -
            (timings.maskBuild ?? 0) -
            (timings.maskWrite ?? 0),
        });
        return { mode, fallbackReason };
      } catch (error) {
        logFailure("效果流程", error, { effect, mode: "abort" });
        // 双保险：即使历史回滚没生效，也把本次建的结果层删掉
        try {
          removeResultLayers(doc);
        } catch {
          // 清理失败不覆盖原始错误
        }
        try {
          await hostControl.resumeHistory({ ...suspension }, false);
        } catch {
          // 回滚失败不覆盖原始错误
        }
        throw error;
      }
    },
    { commandName: historyName },
  );

  return {
    applied: true,
    effect,
    faces: ellipses.length,
    radius,
    expand,
    blockSize,
    color: fillColorHex,
    layerName,
    mode: outcome.mode,
    fallbackReason: outcome.fallbackReason,
  };
};

/** 兼容旧调用：等价于 effect = "blur" */
export const applyMosaicBlur = (options: ApplyMosaicOptions = {}) =>
  applyMosaicEffect({ ...options, effect: "blur" });
