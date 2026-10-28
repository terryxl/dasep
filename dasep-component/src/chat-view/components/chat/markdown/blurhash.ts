/**
 * BlurHash 解码器（纯函数，零依赖）。
 *
 * 用途：图片加载前用极低成本渲染「模糊色块」占位，避免大白框/布局跳动。
 * 算法照 Wolt 官方 JS 参考实现（Base83 解码 + 余弦基反变换 + sRGB/线性互转）。
 *
 * ⚠️ 数据源前提：当前消息模型里没有 blurhash 字段，图片只有 URL。
 * 故本模块由 `ImageBlock` 在**图片 URL 携带 `#blurhash=<hash>` 片段时**才启用；
 * 后端/服务端一旦开始在图片地址上附带该片段，前端无需改动即生效。
 */

/** Base83 字符表（与官方实现一致，顺序不可改）。 */
const DIGITS =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~";

const decode83 = (str: string): number => {
  let value = 0;
  for (let i = 0; i < str.length; i++) {
    const digit = DIGITS.indexOf(str[i]);
    if (digit < 0) return NaN;
    value = value * 83 + digit;
  }
  return value;
};

const sRGBToLinear = (value: number): number => {
  const v = value / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
};

const linearToSRGB = (value: number): number => {
  const v = Math.max(0, Math.min(1, value));
  return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
};

const signPow = (val: number, exp: number): number =>
  Math.sign(val) * Math.pow(Math.abs(val), exp);

const decodeDC = (value: number): [number, number, number] => [
  sRGBToLinear(value >> 16),
  sRGBToLinear((value >> 8) & 255),
  sRGBToLinear(value & 255),
];

const decodeAC = (value: number, maximumValue: number): [number, number, number] => {
  const quantR = Math.floor(value / (19 * 19));
  const quantG = Math.floor(value / 19) % 19;
  const quantB = value % 19;
  return [
    signPow((quantR - 9) / 9, 2) * maximumValue,
    signPow((quantG - 9) / 9, 2) * maximumValue,
    signPow((quantB - 9) / 9, 2) * maximumValue,
  ];
};

export interface BlurhashPixels {
  width: number;
  height: number;
  data: Uint8ClampedArray<ArrayBuffer>;
}

/**
 * 把 blurhash 解码为 RGBA 像素（默认 32×32 足够做模糊占位，再靠 CSS 放大）。
 * 输入非法时返回 null（调用方降级为纯骨架占位，不抛错）。
 */
export function decodeBlurhash(
  hash: string,
  width = 32,
  height = 32,
): BlurhashPixels | null {
  if (typeof hash !== "string" || hash.length < 6) return null;

  const sizeFlag = decode83(hash[0]);
  const numY = Math.floor(sizeFlag / 9) + 1;
  const numX = (sizeFlag % 9) + 1;
  const quantisedMaximumValue = decode83(hash[1]);
  if (Number.isNaN(sizeFlag) || Number.isNaN(quantisedMaximumValue)) return null;

  // 最少 6 + (numX*numY - 1) * 2 个字符
  if (hash.length < 4 + numX * numY * 2) return null;

  const maximumValue = (quantisedMaximumValue + 1) / 166;
  const colors: Array<[number, number, number]> = new Array(numX * numY);
  for (let i = 0; i < numX * numY; i++) {
    if (i === 0) {
      colors[i] = decodeDC(decode83(hash.substring(2, 6)));
    } else {
      colors[i] = decodeAC(decode83(hash.substring(4 + i * 2, 6 + i * 2)), maximumValue);
    }
  }

  const data = new Uint8ClampedArray(new ArrayBuffer(width * height * 4));
  const bytesPerRow = width * 4;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let j = 0; j < numY; j++) {
        for (let i = 0; i < numX; i++) {
          const basis =
            Math.cos((Math.PI * x * i) / width) * Math.cos((Math.PI * y * j) / height);
          const c = colors[i + j * numX];
          r += c[0] * basis;
          g += c[1] * basis;
          b += c[2] * basis;
        }
      }
      const off = x * 4 + y * bytesPerRow;
      data[off] = linearToSRGB(r) * 255;
      data[off + 1] = linearToSRGB(g) * 255;
      data[off + 2] = linearToSRGB(b) * 255;
      data[off + 3] = 255;
    }
  }

  return { width, height, data };
}

/**
 * 解码为可直接用于 `<img src>` 的 dataURL（内部用离屏 canvas 编码）。
 * 非浏览器环境 / canvas 不可用 / 解码失败 → 返回 null。
 */
export function blurhashToDataURL(hash: string, width = 32, height = 32): string | null {
  const px = decodeBlurhash(hash, width, height);
  if (!px || typeof document === "undefined") return null;
  try {
    const cv = document.createElement("canvas");
    cv.width = px.width;
    cv.height = px.height;
    const ctx = cv.getContext("2d");
    if (!ctx) return null;
    ctx.putImageData(new ImageData(px.data, px.width, px.height), 0, 0);
    return cv.toDataURL();
  } catch {
    return null;
  }
}
