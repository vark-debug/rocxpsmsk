import { useEffect, useState, type ReactNode } from "react";

import { photoshop } from "./globals";
import { buildMosaicBaseLayer } from "./api/mosaic/layers";
import { runYuNetSelfTest } from "./api/mosaic/selftest";
import { findMaskLayer, scanDocumentFaces } from "./api/mosaic/scan";
import { applyMosaicEffect } from "./api/mosaic/blur";

/** 效果类型 */
type EffectKind = "blur" | "mosaic" | "frame";

interface EffectOption {
  kind: EffectKind;
  label: string;
  description: string;
}

const EFFECTS: EffectOption[] = [
  { kind: "blur", label: "高斯模糊", description: "椭圆羽化蒙版，只糊人脸" },
  { kind: "mosaic", label: "像素马赛克", description: "按块大小做像素化" },
  { kind: "frame", label: "实心色块", description: "用纯色矩形覆盖人脸" },
];

/** 预设色块，点击即可套用；hex 输入框可自定义 */
const PRESET_COLORS = ["#FFFFFF", "#000000", "#FF0000", "#2680EB", "#808080"];

/** 面板参数默认值：与像素相关的参数统一为 50 */
const DEFAULT_SETTINGS = {
  effect: "blur" as EffectKind,
  blurRadius: 50,
  expandPixels: 50,
  mosaicBlock: 50,
  blockColor: "#FFFFFF",
  debugBoxes: false,
};

type PanelSettings = typeof DEFAULT_SETTINGS;

const SETTINGS_KEY = "rocxpsmsk:panel:v1";

const clampNumber = (
  value: unknown,
  fallback: number,
  min: number,
  max: number,
) =>
  typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.round(value)))
    : fallback;

/** 读取持久化参数；缺失或非法值一律回退默认（像素参数为 50） */
const readSettings = (): PanelSettings => {
  try {
    const raw = window.localStorage.getItem(SETTINGS_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const saved = JSON.parse(raw) as Partial<PanelSettings>;
    return {
      effect:
        saved.effect === "blur" ||
        saved.effect === "mosaic" ||
        saved.effect === "frame"
          ? saved.effect
          : DEFAULT_SETTINGS.effect,
      blurRadius: clampNumber(
        saved.blurRadius,
        DEFAULT_SETTINGS.blurRadius,
        1,
        100,
      ),
      expandPixels: clampNumber(
        saved.expandPixels,
        DEFAULT_SETTINGS.expandPixels,
        -100,
        100,
      ),
      mosaicBlock: clampNumber(
        saved.mosaicBlock,
        DEFAULT_SETTINGS.mosaicBlock,
        4,
        64,
      ),
      blockColor:
        typeof saved.blockColor === "string"
          ? saved.blockColor
          : DEFAULT_SETTINGS.blockColor,
      debugBoxes: saved.debugBoxes === true,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
};

const writeSettings = (settings: PanelSettings) => {
  try {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // 存储不可用时静默忽略，不影响面板使用
  }
};

/**
 * 效果图标：内置 SVG 占位，单色描边、跟随宿主文字色（stroke="currentColor"）。
 * 后续换用户提供的图片时，只需把下面对应项替换成
 *   <img className="mosaic-panel__effect-img" src={iconUrl} alt="" />
 * 布局与激活/禁用样式都无需改动。
 */
const BlurGlyph = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <circle cx="12" cy="12" r="3.5" fill="currentColor" opacity="0.9" />
    <circle
      cx="12"
      cy="12"
      r="7"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeDasharray="2 2"
      opacity="0.7"
    />
    <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="1.2" opacity="0.35" />
  </svg>
);

const MosaicGlyph = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <rect x="4" y="4" width="5" height="5" stroke="currentColor" strokeWidth="1.5" />
    <rect x="9.5" y="4" width="5" height="5" stroke="currentColor" strokeWidth="1.5" />
    <rect x="15" y="4" width="5" height="5" stroke="currentColor" strokeWidth="1.5" />
    <rect x="4" y="9.5" width="5" height="5" stroke="currentColor" strokeWidth="1.5" />
    <rect x="9.5" y="9.5" width="5" height="5" stroke="currentColor" strokeWidth="1.5" />
    <rect x="15" y="9.5" width="5" height="5" stroke="currentColor" strokeWidth="1.5" />
    <rect x="4" y="15" width="5" height="5" stroke="currentColor" strokeWidth="1.5" />
    <rect x="9.5" y="15" width="5" height="5" stroke="currentColor" strokeWidth="1.5" />
    <rect x="15" y="15" width="5" height="5" stroke="currentColor" strokeWidth="1.5" />
  </svg>
);

const FrameGlyph = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <rect x="3.5" y="3.5" width="17" height="17" rx="2" stroke="currentColor" strokeWidth="1.5" />
    <rect x="7" y="7" width="10" height="10" fill="currentColor" opacity="0.85" />
  </svg>
);

/** 集中在这里，便于整体替换为图片资源 */
const EFFECT_ICONS: Record<EffectKind, ReactNode> = {
  blur: <BlurGlyph />,
  mosaic: <MosaicGlyph />,
  frame: <FrameGlyph />,
};

/** 参数行：标题 + 行内提示 + 当前值 + 滑块（UXP 不支持百分比宽度，拉伸交给 flex） */
const SliderField = ({
  label,
  value,
  min,
  max,
  suffix = "px",
  hint,
  disabled = false,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  suffix?: string;
  hint?: string;
  disabled?: boolean;
  onChange?: (value: number) => void;
}) => (
  <div className="mosaic-panel__field">
    <div className="mosaic-panel__field-head">
      <span className="mosaic-panel__field-label">{label}</span>
      {/* 提示紧跟参数名同行显示；超宽截断，不换行、不跳动 */}
      <span className="mosaic-panel__field-hint">{hint}</span>
      <span className="mosaic-panel__field-value">
        {value}
        {suffix}
      </span>
    </div>
    <input
      className="mosaic-panel__slider"
      type="range"
      min={min}
      max={max}
      step={1}
      value={value}
      disabled={disabled}
      onChange={(event) => onChange?.(Number(event.target.value))}
    />
  </div>
);

export const App = () => {
  const initial = readSettings();
  const [effect, setEffect] = useState<EffectKind>(initial.effect);
  const [blurRadius, setBlurRadius] = useState(initial.blurRadius);
  const [expandPixels, setExpandPixels] = useState(initial.expandPixels);
  const [mosaicBlock, setMosaicBlock] = useState(initial.mosaicBlock);
  // 色块颜色保存在 App 层，切换效果不会丢失
  const [blockColor, setBlockColor] = useState(initial.blockColor);
  const [debugBoxes, setDebugBoxes] = useState(initial.debugBoxes);
  const [busy, setBusy] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  /** 面板内轻量状态行：成功/进度用常规色，失败用醒目红色，不再弹模态框 */
  const [status, setStatus] = useState<{
    tone: "info" | "error";
    text: string;
  } | null>(null);

  // 参数持久化：重开面板 / 重启 PS 后恢复
  useEffect(() => {
    writeSettings({
      effect,
      blurRadius,
      expandPixels,
      mosaicBlock,
      blockColor,
      debugBoxes,
    });
  }, [effect, blurRadius, expandPixels, mosaicBlock, blockColor, debugBoxes]);

  const hasBaseLayer = () => {
    try {
      findMaskLayer(photoshop.app.activeDocument);
      return true;
    } catch {
      return false;
    }
  };

  const buildBaseLayer = async () => {
    try {
      const result = await buildMosaicBaseLayer();
      setStatus({
        tone: "info",
        text: `已生成 ${result.layerName}，共复制 ${result.copied} 层`,
      });
    } catch (error) {
      setStatus({
        tone: "error",
        text: `生成底图失败：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  };

  const runSelfTest = async () => {
    try {
      const report = await runYuNetSelfTest();
      // 完整报告输出到 Console，面板只留一行摘要
      console.log(`[MOSAIC] 推理自检\n${report.lines.join("\n")}`);
      setStatus({
        tone: report.passed ? "info" : "error",
        text: report.passed
          ? "推理自检通过（详细数据见 Console）"
          : "推理自检失败（详细数据见 Console）",
      });
    } catch (error) {
      setStatus({
        tone: "error",
        text: `推理自检异常：${String(error)}`,
      });
    }
  };

  const scanFaces = async () => {
    try {
      const result = await scanDocumentFaces({ drawDebug: debugBoxes });
      const sample = `送检 ${result.sampleWidth}x${result.sampleHeight}（level ${result.level}）`;
      if (!result.faces.length) {
        setStatus({ tone: "info", text: `未检测到人脸 · ${sample}` });
        return;
      }
      const lines = result.faces.map(
        (face, index) =>
          `#${index + 1} (${Math.round(face.x)}, ${Math.round(face.y)}) ` +
          `${Math.round(face.width)}x${Math.round(face.height)} ` +
          `score ${face.score.toFixed(3)}`,
      );
      console.log(`[MOSAIC] 检测结果\n${sample}\n${lines.join("\n")}`);
      setStatus({
        tone: "info",
        text: `检测到 ${result.faces.length} 张人脸 · ${sample}`,
      });
    } catch (error) {
      setStatus({
        tone: "error",
        text: `检测失败：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  };

  /** 主操作：没有临时合成层时先自动合成，再执行效果 */
  const runMosaic = async () => {
    if (busy) return;
    const effectLabel =
      EFFECTS.find((option) => option.kind === effect)?.label ?? "";
    setBusy(true);
    setStatus({ tone: "info", text: `处理中：${effectLabel}…` });
    try {
      if (!photoshop.app.activeDocument) {
        setStatus({ tone: "error", text: "请先打开一个 Photoshop 文档" });
        return;
      }

      let autoBuilt = false;
      if (!hasBaseLayer()) {
        await buildMosaicBaseLayer();
        autoBuilt = true;
      }

      const result = await applyMosaicEffect({
        effect,
        radius: blurRadius,
        expand: expandPixels,
        blockSize: mosaicBlock,
        color: blockColor,
      });
      if (!result.applied) {
        setStatus({ tone: "info", text: "未检测到人脸，未做处理" });
        return;
      }

      // 颜色非法时会回退白，直接把提示并入状态行
      const colorFallback =
        result.effect === "frame" &&
        result.color.toUpperCase() !== blockColor.trim().toUpperCase()
          ? `（颜色 ${blockColor} 无效，已回退白色）`
          : "";

      const params =
        result.effect === "blur"
          ? `半径 ${result.radius}px`
          : result.effect === "mosaic"
            ? `块大小 ${result.blockSize}px`
            : `颜色 ${result.color}`;

      const parts = [
        `已处理 ${result.faces} 张人脸`,
        effectLabel,
        params,
        `扩展 ${result.expand}px`,
      ];
      if (autoBuilt) parts.push("已自动合成底图");
      if (result.mode === "pixels") parts.push("像素级兜底");

      setStatus({
        tone: "info",
        text: `${parts.join(" · ")}${colorFallback}`,
      });
    } catch (error) {
      setStatus({
        tone: "error",
        text: `处理失败：${error instanceof Error ? error.message : String(error)}\n详细日志见 UXP Developer Tool 的 Console（过滤 [MOSAIC]）`,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mosaic-panel">
      <header className="mosaic-panel__header">
        <span className="mosaic-panel__title">一键马赛克</span>
      </header>

      <div className="mosaic-panel__section">
        <div className="mosaic-panel__section-head">
          <span className="mosaic-panel__section-title">效果</span>
        </div>
        <div className="mosaic-panel__effects">
          {EFFECTS.map((option) => {
            const classNames = ["mosaic-panel__effect"];
            if (effect === option.kind) {
              classNames.push("mosaic-panel__effect--active");
            }
            return (
              <div
                key={option.kind}
                className={classNames.join(" ")}
                onClick={() => {
                  if (!busy) setEffect(option.kind);
                }}
              >
                <span className="mosaic-panel__effect-icon">
                  {EFFECT_ICONS[option.kind]}
                </span>
                <span className="mosaic-panel__effect-label">
                  {option.label}
                </span>
              </div>
            );
          })}
        </div>
        {/* 效果说明固定占一行，替代原来的悬停提示，避免界面随鼠标移动跳动 */}
        <div className="mosaic-panel__effect-hint">
          {EFFECTS.find((option) => option.kind === effect)?.description}
        </div>
      </div>

      <div className="mosaic-panel__section">
        <div className="mosaic-panel__section-head">
          <span className="mosaic-panel__section-title">参数</span>
        </div>
        {effect === "blur" ? (
          <SliderField
            label="模糊半径"
            value={blurRadius}
            min={1}
            max={100}
            disabled={busy}
            onChange={setBlurRadius}
          />
        ) : null}
        {effect === "mosaic" ? (
          <SliderField
            label="块大小"
            value={mosaicBlock}
            min={4}
            max={64}
            disabled={busy}
            hint="数值越大，马赛克块越粗"
            onChange={setMosaicBlock}
          />
        ) : null}
        {effect === "frame" ? (
          <>
            <div className="mosaic-panel__field">
              <div className="mosaic-panel__field-head">
                <span className="mosaic-panel__field-label">色块颜色</span>
                <span className="mosaic-panel__field-hint">非法值回退白色</span>
                <span className="mosaic-panel__field-value">{blockColor}</span>
              </div>
              {/* hex 输入框固定 7 字符宽度，与快速色板同一行 */}
              <div className="mosaic-panel__color-row">
                <input
                  className="mosaic-panel__hex"
                  type="text"
                  value={blockColor}
                  disabled={busy}
                  placeholder="#FFFFFF"
                  onChange={(event) => setBlockColor(event.target.value)}
                />
                <div className="mosaic-panel__swatches">
                  {PRESET_COLORS.map((preset) => (
                    <div
                      key={preset}
                      className={`mosaic-panel__swatch${
                        blockColor.toUpperCase() === preset
                          ? " mosaic-panel__swatch--active"
                          : ""
                      }`}
                      style={{ backgroundColor: preset }}
                      onClick={() => {
                        if (!busy) setBlockColor(preset);
                      }}
                    />
                  ))}
                </div>
              </div>
            </div>
          </>
        ) : null}
        <SliderField
          label="区域扩展"
          value={expandPixels}
          min={-100}
          max={100}
          disabled={busy}
          hint="正数向外，负数向内"
          onChange={setExpandPixels}
        />
      </div>

      <sp-button
        className="mosaic-panel__primary"
        disabled={busy}
        onclick={() => void runMosaic()}
      >
        {busy ? "处理中…" : "一键马赛克"}
      </sp-button>

      {status ? (
        <div
          className={`mosaic-panel__status mosaic-panel__status--${status.tone}`}
        >
          {status.text.split("\n").map((line, index) => (
            <div key={index}>{line}</div>
          ))}
        </div>
      ) : null}

      <div className="mosaic-panel__section">
        <div
          className="mosaic-panel__section-head"
          onClick={() => setDiagnosticsOpen((value) => !value)}
        >
          <span className="mosaic-panel__section-title">诊断</span>
          <span className="mosaic-panel__section-toggle">
            {diagnosticsOpen ? "收起 ⌃" : "展开 ⌄"}
          </span>
        </div>
        {diagnosticsOpen ? (
          <>
            <div className="mosaic-panel__actions">
              <sp-button
                className="mosaic-panel__secondary"
                variant="secondary"
                quiet
                disabled={busy}
                onclick={() => void buildBaseLayer()}
              >
                合成底图
              </sp-button>
              <sp-button
                className="mosaic-panel__secondary"
                variant="secondary"
                quiet
                disabled={busy}
                onclick={() => void scanFaces()}
              >
                检测人脸
              </sp-button>
              <sp-button
                className="mosaic-panel__secondary"
                variant="secondary"
                quiet
                disabled={busy}
                onclick={() => void runSelfTest()}
              >
                推理自检
              </sp-button>
            </div>
            <label className="mosaic-panel__checkbox">
              <input
                type="checkbox"
                checked={debugBoxes}
                disabled={busy}
                onChange={(event) => setDebugBoxes(event.target.checked)}
              />
              调试：红框描回画布
            </label>
          </>
        ) : null}
      </div>
    </section>
  );
};
