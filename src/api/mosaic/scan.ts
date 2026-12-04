import { photoshop } from "../../globals";
import { MAX_DETECT_EDGE, type DetectedFace } from "./contract";
import { detectFaces } from "./detect";
import { MOSAIC_BASE_LAYER_NAME } from "./layers";

/** 调试描框图层名，每次扫描前会先删掉同名旧层 */
export const FACE_DEBUG_LAYER_NAME = "FACE_BOX_DEBUG";

type PsDocument = typeof photoshop.app.activeDocument;
type PsLayer = PsDocument["layers"][number];
type Bounds = { left: number; top: number; right: number; bottom: number };

export interface FaceScanOptions {
  /** 置信度下限，默认 0.6 */
  minScore?: number;
  /** 文档像素下限：框宽或高小于该值丢弃，默认 12 */
  minFacePixels?: number;
  /** 调试：把框描回画布（红框 + 独立图层） */
  drawDebug?: boolean;
}

export interface FaceScanResult {
  /** 文档坐标系下的人脸框 */
  faces: DetectedFace[];
  layerName: string;
  /** 实际送检的像素尺寸 */
  sampleWidth: number;
  sampleHeight: number;
  /** Photoshop 实际返回的裁剪区域（可能是金字塔层级坐标系） */
  sourceBounds: Bounds;
  /** 取样用的金字塔层级，0 表示全分辨率 */
  level: number;
  debugLayerName?: string;
}

/** 找到 S1 产出的底图图层 */
export const findMaskLayer = (doc: PsDocument): PsLayer => {
  const layer = Array.from(doc.layers).find(
    (item) => item.name === MOSAIC_BASE_LAYER_NAME,
  );
  if (!layer) {
    throw new Error(
      `未找到底图图层 ${MOSAIC_BASE_LAYER_NAME}。若上一次「应用模糊」已成功，该临时层会被自动清理，请重新点击「合成底图」后再试`,
    );
  }
  return layer;
};

/**
 * 送检坐标 -> 文档坐标。
 *
 * getPixels 会把请求的 sourceBounds 裁到真正有像素的区域，且可能走金字塔缓存层级，
 * 此时返回的 sourceBounds 是层级坐标。因此 x/y 缩放比必须分别按返回值计算，
 * 再乘 2^level 换回全分辨率文档坐标。
 */
const toDocumentFaces = (
  detected: DetectedFace[],
  context: {
    bounds: Bounds;
    sourceBounds: Bounds;
    sampleWidth: number;
    sampleHeight: number;
    levelScale: number;
  },
): DetectedFace[] => {
  const { bounds, sourceBounds, sampleWidth, sampleHeight, levelScale } = context;
  const sourceWidth = sourceBounds.right - sourceBounds.left;
  const sourceHeight = sourceBounds.bottom - sourceBounds.top;
  if (sourceWidth <= 0 || sourceHeight <= 0) return [];

  const scaleX = sampleWidth / sourceWidth;
  const scaleY = sampleHeight / sourceHeight;

  return detected.map((face) => ({
    x: (sourceBounds.left + face.x / scaleX) * levelScale,
    y: (sourceBounds.top + face.y / scaleY) * levelScale,
    width: (face.width / scaleX) * levelScale,
    height: (face.height / scaleY) * levelScale,
    score: face.score,
  }));
};

/** 过滤过小框，并把越界框裁剪到图层范围内；完全越界的丢弃 */
const clipAndFilterFaces = (
  faces: DetectedFace[],
  bounds: Bounds,
  minFacePixels: number,
): DetectedFace[] => {
  const result: DetectedFace[] = [];
  for (const face of faces) {
    const left = Math.max(face.x, bounds.left);
    const top = Math.max(face.y, bounds.top);
    const right = Math.min(face.x + face.width, bounds.right);
    const bottom = Math.min(face.y + face.height, bounds.bottom);
    const width = right - left;
    const height = bottom - top;
    if (width <= 0 || height <= 0) continue;
    if (width < minFacePixels || height < minFacePixels) continue;
    result.push({ x: left, y: top, width, height, score: face.score });
  }
  return result;
};

/** 删除上次留下的调试图层，避免重复扫描时堆积 */
const removeDebugLayer = (doc: PsDocument) => {
  for (const layer of Array.from(doc.layers)) {
    if (layer.name !== FACE_DEBUG_LAYER_NAME) continue;
    try {
      layer.delete();
    } catch {
      // 图层可能已被用户删除
    }
  }
};

/**
 * 在独立图层上把每个框描成红框。
 *
 * putPixels 会替换 targetBounds 内的整层内容，逐框分别写入只剩最后一次，
 * 因此这里先算所有框的联合区域，把全部框画进同一张缓冲，只调用一次 putPixels。
 */
const drawDebugBoxes = async (
  doc: PsDocument,
  faces: DetectedFace[],
  lineWidth = 2,
): Promise<string> => {
  // 描框可能超出画布，先夹到文档范围内，避免 putPixels 拒绝越界
  const rects = faces
    .map((face) => ({
      left: Math.max(0, Math.round(face.x) - lineWidth),
      top: Math.max(0, Math.round(face.y) - lineWidth),
      right: Math.min(doc.width, Math.round(face.x + face.width) + lineWidth),
      bottom: Math.min(
        doc.height,
        Math.round(face.y + face.height) + lineWidth,
      ),
    }))
    .filter((rect) => rect.right > rect.left && rect.bottom > rect.top);
  if (!rects.length) throw new Error("没有可描框的人脸");

  const union = rects.reduce(
    (acc, rect) => ({
      left: Math.min(acc.left, rect.left),
      top: Math.min(acc.top, rect.top),
      right: Math.max(acc.right, rect.right),
      bottom: Math.max(acc.bottom, rect.bottom),
    }),
    { ...rects[0] },
  );

  const width = union.right - union.left;
  const height = union.bottom - union.top;
  const data = new Uint8Array(width * height * 4);
  const paint = (px: number, py: number) => {
    if (px < 0 || py < 0 || px >= width || py >= height) return;
    const offset = (py * width + px) * 4;
    data[offset] = 255;
    data[offset + 1] = 0;
    data[offset + 2] = 0;
    data[offset + 3] = 255;
  };

  for (const rect of rects) {
    const boxWidth = rect.right - rect.left;
    const boxHeight = rect.bottom - rect.top;
    const offsetX = rect.left - union.left;
    const offsetY = rect.top - union.top;
    for (let x = 0; x < boxWidth; x++) {
      for (let t = 0; t < lineWidth; t++) {
        paint(offsetX + x, offsetY + t);
        paint(offsetX + x, offsetY + boxHeight - 1 - t);
      }
    }
    for (let y = 0; y < boxHeight; y++) {
      for (let t = 0; t < lineWidth; t++) {
        paint(offsetX + t, offsetY + y);
        paint(offsetX + boxWidth - 1 - t, offsetY + y);
      }
    }
  }

  const layer = await doc.createPixelLayer({ name: FACE_DEBUG_LAYER_NAME });
  if (!layer) throw new Error("创建调试图层失败");

  // 新建层落在当前活动层之上，这里再提到栈顶，避免被其它图层挡住
  const topLayer = doc.layers[0];
  if (topLayer && topLayer.id !== layer.id) {
    layer.move(topLayer, photoshop.constants.ElementPlacement.PLACEBEFORE);
  }

  const imageData = await photoshop.imaging.createImageDataFromBuffer(data, {
    width,
    height,
    components: 4,
    chunky: true,
    colorSpace: "RGB",
  });
  try {
    await photoshop.imaging.putPixels({
      documentID: doc.id,
      layerID: layer.id,
      imageData,
      targetBounds: { left: union.left, top: union.top, width, height },
    });
  } finally {
    await imageData.dispose();
  }

  return FACE_DEBUG_LAYER_NAME;
};

/**
 * S4：从 MASK_SRC 取样（长边不超过 1280）-> C++ 检测 -> 映射回文档坐标。
 * 取样与描框各占一次 modal（推理不占用 modal），无脸时返回空数组且只清理旧调试图层。
 */
export const scanDocumentFaces = async (
  options: FaceScanOptions = {},
): Promise<FaceScanResult> => {
  if (!photoshop.app.documents.length) {
    throw new Error("请先打开一个 Photoshop 文档");
  }

  const minScore = options.minScore ?? 0.6;
  const minFacePixels = options.minFacePixels ?? 12;
  const doc = photoshop.app.activeDocument;

  // 1) 取样：拿 MASK_SRC 的像素（缩到长边 1280）
  const sample = await photoshop.core.executeAsModal(
    async () => {
      const layer = findMaskLayer(doc);
      // DOM 返回的 bounds 是宿主对象，直接传给 imaging 会被 UXP 的键校验拒绝（Missing key: left），
      // 必须先摊平成普通对象，再交给 getPixels。
      const rawBounds = layer.boundsNoEffects;
      const bounds = {
        left: Math.round(rawBounds.left),
        top: Math.round(rawBounds.top),
        right: Math.round(rawBounds.right),
        bottom: Math.round(rawBounds.bottom),
      };
      const boundsWidth = bounds.right - bounds.left;
      const boundsHeight = bounds.bottom - bounds.top;
      if (![bounds.left, bounds.top, bounds.right, bounds.bottom].every(Number.isFinite)) {
        throw new Error("底图图层边界无效");
      }
      if (boundsWidth <= 0 || boundsHeight <= 0) {
        throw new Error("底图图层没有像素内容");
      }

      const scale = Math.min(
        1,
        MAX_DETECT_EDGE / Math.max(boundsWidth, boundsHeight),
      );
      const targetSize = {
        width: Math.max(1, Math.round(boundsWidth * scale)),
        height: Math.max(1, Math.round(boundsHeight * scale)),
      };

      const pixelResult = await photoshop.imaging.getPixels({
        documentID: doc.id,
        layerID: layer.id,
        sourceBounds: bounds,
        targetSize,
        componentSize: 8,
        colorSpace: "RGB",
        applyAlpha: true,
      });

      try {
        const raw = await pixelResult.imageData.getData({ chunky: true });
        // UXP 返回的 8bit 数据应是 Uint8Array；这里复制一份普通缓冲，
        // 既避免跨 realm 的 instanceof 问题，也保证离开 modal 后数据仍然有效。
        const pixels =
          raw instanceof Uint8Array
            ? new Uint8Array(raw)
            : new Uint8Array(raw as unknown as ArrayLike<number>);
        return {
          layerName: layer.name,
          bounds,
          // 同样摊平成普通对象：映射在 modal 之外进行，宿主对象届时可能已失效
          sourceBounds: {
            left: pixelResult.sourceBounds.left,
            top: pixelResult.sourceBounds.top,
            right: pixelResult.sourceBounds.right,
            bottom: pixelResult.sourceBounds.bottom,
          },
          level: pixelResult.level,
          width: pixelResult.imageData.width,
          height: pixelResult.imageData.height,
          channels: pixelResult.imageData.components === 4 ? 4 : 3,
          pixels,
        };
      } finally {
        await pixelResult.imageData.dispose();
      }
    },
    { commandName: "一键马赛克：取样" },
  );

  // 2) 推理：在 modal 之外跑，避免长时间占用 Photoshop 模态
  const detected = await detectFaces(
    sample.pixels,
    sample.width,
    sample.height,
    sample.channels === 4 ? 4 : 3,
    minScore,
  );

  // 3) 映射 + 过滤
  const mapped = toDocumentFaces(detected.faces, {
    bounds: sample.bounds,
    sourceBounds: sample.sourceBounds,
    sampleWidth: sample.width,
    sampleHeight: sample.height,
    levelScale: 2 ** sample.level,
  });
  const faces = clipAndFilterFaces(mapped, sample.bounds, minFacePixels);

  // 4) 调试描框：先清理旧层，无脸时不建新层
  let debugLayerName: string | undefined;
  if (options.drawDebug) {
    debugLayerName = await photoshop.core.executeAsModal(
      async () => {
        removeDebugLayer(doc);
        if (!faces.length) return undefined;
        return drawDebugBoxes(doc, faces);
      },
      { commandName: "一键马赛克：描框" },
    );
  }

  return {
    faces,
    layerName: sample.layerName,
    sampleWidth: sample.width,
    sampleHeight: sample.height,
    sourceBounds: {
      left: sample.sourceBounds.left,
      top: sample.sourceBounds.top,
      right: sample.sourceBounds.right,
      bottom: sample.sourceBounds.bottom,
    },
    level: sample.level,
    debugLayerName,
  };
};
