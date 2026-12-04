import { photoshop } from "../../globals";

type PsDocument = typeof photoshop.app.activeDocument;
type PsLayer = PsDocument["layers"][number];

/** 合并后底图图层的名称，后续段落按此名定位该层 */
export const MOSAIC_BASE_LAYER_NAME = "MASK_SRC";

export interface MosaicBaseLayer {
  layerId: number;
  layerName: string;
  bounds: { left: number; top: number; right: number; bottom: number };
  documentWidth: number;
  documentHeight: number;
  /** 复制出的图层数，等于复制前的顶层图层数 */
  copied: number;
}

/**
 * 用 DOM 的 mergeVisibleLayers() 合并可见副本。
 * 只依赖可见性，不依赖选择集：合并不是"选中再合并"，而是"可见即参与"。
 * 原始图层临时隐藏，合并结束后在 finally 里恢复，保证异常路径也不改变原文档可见性。
 */
const mergeVisibleCopies = async (
  doc: PsDocument,
  originals: PsLayer[],
) => {
  const saved = originals.map((layer) => ({ layer, visible: layer.visible }));

  for (const { layer } of saved) layer.visible = false;

  try {
    await doc.mergeVisibleLayers();
  } finally {
    for (const { layer, visible } of saved) {
      try {
        layer.visible = visible;
      } catch {
        // 图层已不存在
      }
    }
  }
};

/**
 * S1：复制文档全部顶层图层（含背景层、隐藏层、图层组），
 * 只合并可见副本，隐藏副本直接删除，最终留下原图层 + 单层可见的 MASK_SRC。
 * 失败时删除本次产生的所有图层。
 */
export const buildMosaicBaseLayer = async (): Promise<MosaicBaseLayer> => {
  if (!photoshop.app.documents.length) {
    throw new Error("请先打开一个 Photoshop 文档");
  }

  return photoshop.core.executeAsModal(
    async () => {
      const doc = photoshop.app.activeDocument;
      const originals = Array.from(doc.layers);
      if (!originals.length) throw new Error("当前文档没有可复制的图层");

      const originalIds = new Set(originals.map((layer) => layer.id));
      // 副本统一堆到栈顶，保证合并时不会夹带原始图层
      const anchor = doc.layers[0];
      const copies: PsLayer[] = [];
      const visibleCopies: PsLayer[] = [];

      try {
        for (const original of originals) {
          const copy = await original.duplicate(
            anchor,
            photoshop.constants.ElementPlacement.PLACEBEFORE,
          );
          if (!copy) throw new Error(`复制图层失败：${original.name}`);
          copies.push(copy);
          // 副本继承原图层可见性，隐藏层副本不参与合并
          if (copy.visible) visibleCopies.push(copy);
        }

        if (doc.layers.length !== originals.length * 2) {
          throw new Error(
            `复制结果异常：图层数 ${doc.layers.length}，预期 ${originals.length * 2}`,
          );
        }

        // 隐藏副本不参与合并，也不留在文档里成为多余图层
        const visibleIds = new Set(visibleCopies.map((layer) => layer.id));
        for (const copy of copies) {
          if (visibleIds.has(copy.id)) continue;
          copy.delete();
        }

        if (!visibleCopies.length) {
          throw new Error("当前文档没有可见图层，无法生成底图");
        }

        // 只有一层可见副本时无需调用合并命令（此时命令不可用）
        if (visibleCopies.length > 1) {
          await mergeVisibleCopies(doc, originals);
        }

        // 校验：可见副本必须合成一层，且原始图层一个不少
        const remaining = Array.from(doc.layers);
        const remainingIds = new Set(remaining.map((layer) => layer.id));
        const lost = [...originalIds].filter((id) => !remainingIds.has(id));
        if (lost.length) {
          throw new Error(`合并误删原始图层（id: ${lost.join(", ")}）`);
        }

        const merged = remaining.find((layer) => !originalIds.has(layer.id));
        if (!merged) throw new Error("未找到合并后的底图图层");
        if (remaining.length !== originals.length + 1) {
          throw new Error(
            `合并结果异常：图层数 ${remaining.length}，预期 ${originals.length + 1}`,
          );
        }

        merged.name = MOSAIC_BASE_LAYER_NAME;
        // 该层后续要作为马赛克结果层使用，显式置为可见
        merged.visible = true;

        const bounds = merged.bounds;
        return {
          layerId: merged.id,
          layerName: merged.name,
          bounds: {
            left: bounds.left,
            top: bounds.top,
            right: bounds.right,
            bottom: bounds.bottom,
          },
          documentWidth: doc.width,
          documentHeight: doc.height,
          copied: copies.length,
        };
      } catch (error) {
        // 回滚：删除本次新增的全部顶层图层（含已合并的结果层），原始图层保持不动
        for (const layer of Array.from(doc.layers)) {
          if (originalIds.has(layer.id)) continue;
          try {
            layer.delete();
          } catch {
            // 图层已被合并掉或已删除
          }
        }
        throw error;
      }
    },
    { commandName: "一键马赛克：复制并合并图层" },
  );
};
