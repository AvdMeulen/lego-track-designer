import { TestBed } from '@angular/core/testing';
import { TrackCanvas } from '../../shared/canvas/track-canvas';
import { FloorPlan } from '../../shared/models/floor-plan';
import { emptyLayout } from '../layout-engine/generate';
import { exportSvgElementToPng, prepareSvgForExport, renderSvgToCanvas } from './png-export';

describe('png-export', () => {
  it('exports the download helper', () => {
    expect(typeof exportSvgElementToPng).toBe('function');
  });

  it('inlines computed CSS, preserves viewBox aspect ratio, and expands backdrop/grid', async () => {
    await TestBed.configureTestingModule({
      imports: [TrackCanvas],
    }).compileComponents();

    const fixture = TestBed.createComponent(TrackCanvas);
    const floorPlan: FloorPlan = {
      id: 'room-test',
      name: 'Room',
      outer: {
        id: 'outer',
        points: [
          { x: -160, y: 90 },
          { x: 220, y: 90 },
          { x: 220, y: 260 },
          { x: 330, y: 260 },
          { x: 330, y: 420 },
          { x: -160, y: 420 },
        ],
      },
      obstacles: [
        {
          id: 'obs-1',
          points: [
            { x: -15, y: 225 },
            { x: 65, y: 225 },
            { x: 65, y: 290 },
            { x: -15, y: 290 },
          ],
        },
      ],
    };

    fixture.componentRef.setInput('floorPlan', floorPlan);
    fixture.componentRef.setInput('layout', {
      ...emptyLayout(),
      parts: [
        { instanceId: 'sw1', partId: 'switch-left', label: 1, x: 28, y: 300, rotation: 0 },
        { instanceId: 'st1', partId: 'straight-16', label: 2, x: 12, y: 300, rotation: 0 },
        { instanceId: 'cv1', partId: 'curve-22', label: 3, x: -120, y: 120, rotation: 0 },
        { instanceId: 'st2', partId: 'straight-16', label: 4, x: 290, y: 400, rotation: 0 },
      ],
      marks: [
        { kind: 'parking', x: 306, y: 400, angle: 0, text: 'P1', partInstanceId: 'st2' },
      ],
    });
    fixture.detectChanges();

    const comp = fixture.componentInstance;
    // Simulate zoomed-in & panned view plus hover measurement before exporting fullViewBox.
    comp.zoom.set(2.5);
    comp.panX.set(80);
    comp.panY.set(60);
    comp.hoverMeasure.set({ x: 10, y: 10, text: '120 cm' });
    fixture.detectChanges();

    const svg = fixture.nativeElement.querySelector('svg') as SVGSVGElement;
    const fullBox = comp.fullViewBox();
    const { svg: prepared, width, height } = prepareSvgForExport(svg, fullBox);

    // Aspect ratio matches fullViewBox (not distorted to 800x600).
    const [minX, minY, vbWidth, vbHeight] = fullBox.split(' ').map(Number);
    expect(width / height).toBeCloseTo(vbWidth / vbHeight, 2);
    expect(Math.max(width, height)).toBeGreaterThanOrEqual(1600);

    // Backdrop & grid cover the full viewBox even though canvas was zoomed in.
    const backdrop = prepared.querySelector('rect.backdrop')!;
    expect(Number(backdrop.getAttribute('x'))).toBeCloseTo(minX, 3);
    expect(Number(backdrop.getAttribute('y'))).toBeCloseTo(minY, 3);
    expect(Number(backdrop.getAttribute('width'))).toBeCloseTo(vbWidth, 3);
    expect(Number(backdrop.getAttribute('height'))).toBeCloseTo(vbHeight, 3);
    expect((backdrop as SVGElement).style.fill).toBe('rgb(239, 228, 212)');

    // Hover measurement tooltip is omitted from export.
    expect(prepared.querySelector('.measure')).toBeNull();

    // Switch outline keeps fill: none instead of defaulting to black.
    const switchOutline = prepared.querySelector('path.body.outline') as SVGElement;
    expect(switchOutline).toBeTruthy();
    expect(switchOutline.style.fill).toBe('none');

    // Badge circle and label text keep their computed styles.
    const badge = prepared.querySelector('circle.badge') as SVGElement;
    expect(badge.style.fill).toBe('rgb(255, 253, 248)');

    const label = prepared.querySelector('text.label') as SVGElement;
    expect(label.style.fontSize).toBe('3.4px');
    expect(label.style.textAnchor).toBe('middle');
    expect(label.style.dominantBaseline).toBe('central');

    // Mark callout pill and white text keep their computed styles.
    const markPill = prepared.querySelector('rect.mark-pill') as SVGElement;
    expect(markPill).toBeTruthy();
    expect(markPill.style.fill).toBe('rgb(31, 122, 61)');
    const markText = prepared.querySelector('text.mark-text') as SVGElement;
    expect(markText.style.fill).toBe('rgb(255, 255, 255)');
    expect(markText.style.textAnchor).toBe('middle');

    // Rasterize to canvas and check real pixels (backdrop, floor, switch green).
    const canvas = await renderSvgToCanvas(svg, fullBox);
    const ctx = canvas.getContext('2d')!;
    const pixelAtWorld = (wx: number, wy: number) => {
      const px = Math.round(((wx - minX) / vbWidth) * canvas.width);
      const py = Math.round(((wy - minY) / vbHeight) * canvas.height);
      return Array.from(ctx.getImageData(px, py, 1, 1).data);
    };

    // Outside L-room cutout (top-right): backdrop beige #efe4d4 (239, 228, 212), not black.
    const [br, bg, bb] = pixelAtWorld(280, 150);
    expect(br).toBeGreaterThan(220);
    expect(bg).toBeGreaterThan(210);
    expect(bb).toBeGreaterThan(195);

    // Inside room floor (off-grid): #fffdf8 (255, 253, 248), not black.
    const [fr, fg, fb] = pixelAtWorld(8, 152);
    expect(fr).toBeGreaterThan(245);
    expect(fg).toBeGreaterThan(245);
    expect(fb).toBeGreaterThan(240);

    // Obstacle inside room: blended #c9b8a4 at 50% opacity over #fffdf8 -> ~(228, 219, 206).
    const [or, og, ob] = pixelAtWorld(24, 264);
    expect(or).toBeGreaterThan(200);
    expect(og).toBeGreaterThan(190);
    expect(ob).toBeGreaterThan(180);

    // Switch body (away from center badge): green #2d7a3a (45, 122, 58), not black.
    const [sr, sg, sb] = pixelAtWorld(34, 300);
    expect(sg).toBeGreaterThan(95);
    expect(sg).toBeGreaterThan(sr + 30);
    expect(sg).toBeGreaterThan(sb + 20);
  });
});
