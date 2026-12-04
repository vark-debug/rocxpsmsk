import { hybridPlugin, uxp } from "../../globals";
import { YUNET_MODEL_RELATIVE_PATH, type DetectFacesResult } from "./contract";

/** UXP Entry 的最小类型：只需要按名字取子项与 nativePath */
interface PluginFolderEntry {
  getEntry(name: string): Promise<PluginFolderEntry>;
  nativePath?: string;
}

/** @adobe/cc-ext-uxp-types 没有声明 storage.localFileSystem，这里补一个最小视图 */
const pluginFileSystem = (
  uxp.storage as unknown as {
    localFileSystem: { getPluginFolder(): Promise<PluginFolderEntry> };
  }
).localFileSystem;

let modelPathPromise: Promise<string> | null = null;

/**
 * 插件目录内模型的绝对路径。
 * C++ 侧用 fopen 直接读，路径必须来自 UXP 的 nativePath，不能用相对路径。
 */
export const resolveModelPath = (): Promise<string> => {
  if (!modelPathPromise) {
    modelPathPromise = (async () => {
      const pluginFolder = await pluginFileSystem.getPluginFolder();
      let entry = pluginFolder;
      for (const segment of YUNET_MODEL_RELATIVE_PATH.split("/")) {
        entry = await entry.getEntry(segment);
      }
      const nativePath = entry.nativePath;
      if (!nativePath) {
        throw new Error("无法取得模型文件绝对路径");
      }
      return nativePath;
    })().catch((error) => {
      modelPathPromise = null;
      throw error;
    });
  }
  return modelPathPromise;
};

/**
 * 调用 Hybrid C++ 的 detect_faces。
 * 像素必须走 Uint8Array 通道：对象/数组会在 C++ 侧被拒绝。
 */
export const detectFaces = async (
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: 3 | 4,
  scoreThreshold = 0.5,
): Promise<DetectFacesResult> => {
  if (!(pixels instanceof Uint8Array)) {
    throw new Error("pixels 必须是 Uint8Array");
  }

  const modelPath = await resolveModelPath();
  const addon = await hybridPlugin();
  return addon.detect_faces(
    pixels,
    width,
    height,
    channels,
    scoreThreshold,
    modelPath,
  );
};
