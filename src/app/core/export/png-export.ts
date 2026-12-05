const SVG_NS = 'http://www.w3.org/2000/svg';
const TARGET_MAX_DIMENSION = 2400;
const MAX_SCALE = 10;

const SHAPE_STYLE_PROPERTIES = [
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-miterlimit',
  'stroke-dasharray',
  'stroke-dashoffset',
  'opacity',
  'visibility',
  'paint-order',
] as const;

const TEXT_STYLE_PROPERTIES = [
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'letter-spacing',
  'text-anchor',
  'dominant-baseline',
  'alignment-baseline',
] as const;

const TEXT_TAGS = new Set(['text', 'tspan', 'textpath']);

interface ViewBox {
  minX: number;
  minY: number;
  width: number;
  height: number;
}

export interface PreparedSvgExport {
  svg: SVGSVGElement;
  width: number;
  height: number;
}

export function prepareSvgForExport(svg: SVGSVGElement, viewBox?: string): PreparedSvgExport {
  const clone = svg.cloneNode(true) as SVGSVGElement;
  inlineComputedStyles(svg, clone);

  const box = resolveViewBox(svg, viewBox);
  const scale = computeExportScale(box.width, box.height);
  const width = Math.max(1, Math.round(box.width * scale));
  const height = Math.max(1, Math.round(box.height * scale));

  clone.setAttribute('xmlns', SVG_NS);
  clone.setAttribute('viewBox', `${box.minX} ${box.minY} ${box.width} ${box.height}`);
  clone.setAttribute('width', `${width}`);
  clone.setAttribute('height', `${height}`);
  clone.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  clone.style.removeProperty('width');
  clone.style.removeProperty('height');

  syncBackdropAndGrid(clone, box);
  for (const measure of Array.from(clone.querySelectorAll('.measure'))) {
    measure.remove();
  }

  return { svg: clone, width, height };
}

export async function renderSvgToCanvas(
  svg: SVGSVGElement,
  viewBox?: string,
): Promise<HTMLCanvasElement> {
  const { svg: prepared, width, height } = prepareSvgForExport(svg, viewBox);
  const xml = new XMLSerializer().serializeToString(prepared);
  const blob = new Blob([xml], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);

  try {
    const image = await loadImage(url);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) {
      throw new Error('Could not create canvas context');
    }
    context.fillStyle = '#fffdf8';
    context.fillRect(0, 0, width, height);
    context.drawImage(image, 0, 0, width, height);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function exportSvgElementToPng(
  svg: SVGSVGElement,
  filename = 'lego-track-design.png',
  viewBox?: string,
): Promise<void> {
  const canvas = await renderSvgToCanvas(svg, viewBox);
  await downloadCanvas(canvas, filename);
}

function inlineComputedStyles(source: SVGSVGElement, clone: SVGSVGElement): void {
  const srcElements: Element[] = [source, ...Array.from(source.querySelectorAll('*'))];
  const dstElements: Element[] = [clone, ...Array.from(clone.querySelectorAll('*'))];
  const count = Math.min(srcElements.length, dstElements.length);

  for (let i = 0; i < count; i += 1) {
    const src = srcElements[i];
    const dst = dstElements[i];
    if (!(dst instanceof SVGElement)) {
      continue;
    }
    const computed = window.getComputedStyle(src);
    if (computed.display === 'none') {
      dst.style.setProperty('display', 'none');
      continue;
    }
    if (i > 0) {
      for (const prop of SHAPE_STYLE_PROPERTIES) {
        const value = computed.getPropertyValue(prop);
        if (value) {
          dst.style.setProperty(prop, value);
        }
      }
    }
    const tag = src.tagName.toLowerCase();
    if (tag === 'svg') {
      const fontFamily = computed.getPropertyValue('font-family');
      if (fontFamily) {
        dst.style.setProperty('font-family', fontFamily);
      }
    } else if (TEXT_TAGS.has(tag)) {
      for (const prop of TEXT_STYLE_PROPERTIES) {
        const value = computed.getPropertyValue(prop);
        if (value) {
          dst.style.setProperty(prop, value);
        }
      }
    }
  }
}

function parseViewBox(raw: string | null | undefined): ViewBox | null {
  if (!raw) {
    return null;
  }
  const parts = raw
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    return null;
  }
  const [minX, minY, width, height] = parts;
  if (width <= 0 || height <= 0) {
    return null;
  }
  return { minX, minY, width, height };
}

function resolveViewBox(svg: SVGSVGElement, viewBox?: string): ViewBox {
  const parsed = parseViewBox(viewBox) ?? parseViewBox(svg.getAttribute('viewBox'));
  if (parsed) {
    return parsed;
  }
  const rect = svg.getBoundingClientRect();
  return {
    minX: 0,
    minY: 0,
    width: svg.clientWidth || rect.width || 1200,
    height: svg.clientHeight || rect.height || 800,
  };
}

function computeExportScale(width: number, height: number): number {
  const longest = Math.max(width, height, 1);
  return Math.min(MAX_SCALE, TARGET_MAX_DIMENSION / longest);
}

function syncBackdropAndGrid(clone: SVGSVGElement, box: ViewBox): void {
  const backdrop = clone.querySelector('rect.backdrop');
  if (backdrop) {
    backdrop.setAttribute('x', `${box.minX}`);
    backdrop.setAttribute('y', `${box.minY}`);
    backdrop.setAttribute('width', `${box.width}`);
    backdrop.setAttribute('height', `${box.height}`);
  }

  const grid = clone.querySelector('g.grid');
  if (!grid) {
    return;
  }
  const existingLines = Array.from(grid.querySelectorAll('line'));
  const lineStyle = existingLines[0]?.getAttribute('style') ?? '';
  const step = inferGridStep(existingLines);
  const startX = Math.floor(box.minX / step) * step;
  const startY = Math.floor(box.minY / step) * step;

  grid.replaceChildren();
  for (let x = startX; x <= box.minX + box.width + step; x += step) {
    const line = document.createElementNS(SVG_NS, 'line');
    line.setAttribute('x1', `${x}`);
    line.setAttribute('x2', `${x}`);
    line.setAttribute('y1', `${box.minY}`);
    line.setAttribute('y2', `${box.minY + box.height}`);
    if (lineStyle) {
      line.setAttribute('style', lineStyle);
    }
    grid.appendChild(line);
  }
  for (let y = startY; y <= box.minY + box.height + step; y += step) {
    const line = document.createElementNS(SVG_NS, 'line');
    line.setAttribute('x1', `${box.minX}`);
    line.setAttribute('x2', `${box.minX + box.width}`);
    line.setAttribute('y1', `${y}`);
    line.setAttribute('y2', `${y}`);
    if (lineStyle) {
      line.setAttribute('style', lineStyle);
    }
    grid.appendChild(line);
  }
}

function inferGridStep(lines: SVGLineElement[]): number {
  const xs = Array.from(
    new Set(
      lines
        .filter((line) => line.getAttribute('x1') === line.getAttribute('x2'))
        .map((line) => Number(line.getAttribute('x1')))
        .filter(Number.isFinite),
    ),
  ).sort((a, b) => a - b);
  if (xs.length >= 2) {
    const delta = xs[1] - xs[0];
    if (delta > 0) {
      return delta;
    }
  }
  return 16;
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Could not rasterize SVG'));
    image.src = url;
  });
}

function downloadCanvas(canvas: HTMLCanvasElement, filename: string): Promise<void> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('PNG export failed'));
        return;
      }
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      resolve();
    }, 'image/png');
  });
}
