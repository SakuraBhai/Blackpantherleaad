/**
 * Liquid switch: a glass pill that stretches towards the chosen item, wobbles into
 * place, and can be dragged with a finger. It only follows the `.active` class, so
 * the rest of the app keeps switching things exactly as before.
 */
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
// Edge facing the target moves first, the edge left behind follows: that is the stretch.
// Damping is just under critical, so it glides in with only a hint of overshoot.
const LEAD = { k: 330, c: 33 };
const TRAIL = { k: 190, c: 26 };
const DRAG_LEAD = { k: 1100, c: 62 };
const DRAG_TRAIL = { k: 620, c: 46 };
const FRAME = 1 / 120;
const DRAG_START = 6;

class LiquidSwitch {
  constructor(root, itemSelector) {
    this.root = root;
    this.items = [...root.querySelectorAll(itemSelector)];
    this.pill = document.createElement('span');
    this.pill.className = 'liquid-pill';
    this.pill.setAttribute('aria-hidden', 'true');
    root.prepend(this.pill);
    root.classList.add('liquid');

    this.active = null;
    this.drag = null;
    this.frame = 0;
    this.edges = null; // [start, end] along the axis, each { x, v }
    this.target = null;

    const classes = new MutationObserver(() => this.follow());
    this.items.forEach((item) => classes.observe(item, { attributes: true, attributeFilter: ['class'] }));
    // Covers rotation and hidden pages becoming visible
    new ResizeObserver(() => {
      if (!this.drag) this.jump();
    }).observe(root);

    root.addEventListener('pointerdown', (e) => this.onDown(e));
    root.addEventListener('pointermove', (e) => this.onMove(e));
    root.addEventListener('pointerup', (e) => this.onUp(e));
    root.addEventListener('pointercancel', () => this.cancel());
    // The click that ends a drag must not also press the item under the finger
    root.addEventListener('click', (e) => {
      if (!this.swallowClick) return;
      this.swallowClick = false;
      e.preventDefault();
      e.stopPropagation();
    }, true);
    this.jump();
  }

  get current() {
    return this.items.find((item) => item.classList.contains('active')) || null;
  }

  /** Items sit in a column in the desktop menu and in a row everywhere else */
  get vertical() {
    const [a, b] = this.items;
    return b.offsetTop > a.offsetTop + a.offsetHeight / 2;
  }

  box(item) {
    return this.vertical
      ? { start: item.offsetTop, size: item.offsetHeight, cross: item.offsetLeft, thick: item.offsetWidth }
      : { start: item.offsetLeft, size: item.offsetWidth, cross: item.offsetTop, thick: item.offsetHeight };
  }

  /** Place the pill with no animation */
  jump() {
    this.stop();
    this.active = this.current;
    this.root.classList.remove('is-flowing');
    this.pill.hidden = !this.active || !this.root.offsetWidth;
    if (this.pill.hidden) {
      this.edges = null;
      return;
    }
    this.land(this.box(this.active));
  }

  land(box) {
    this.target = box;
    this.edges = [{ x: box.start, v: 0 }, { x: box.start + box.size, v: 0 }];
    this.setBase(box);
    this.pill.style.transform = this.shape(this.edges);
  }

  /** The pill keeps one size; stretching is transform only, so it never triggers layout */
  setBase(box) {
    this.base = box;
    this.pill.style.width = `${this.vertical ? box.thick : box.size}px`;
    this.pill.style.height = `${this.vertical ? box.size : box.thick}px`;
  }

  stop() {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    if (!this.flow) return;
    // Interrupted midway: carry on from the same place and speed
    const t = this.flow.anim.currentTime ?? Infinity;
    const i = Math.min(this.flow.samples.length - 1, Math.max(0, Math.floor(t / 1000 / FRAME)));
    this.edges = this.flow.samples[i].map((e) => ({ ...e }));
    this.flow.anim.cancel();
    this.flow = null;
    this.pill.style.transform = this.shape(this.edges);
  }

  follow() {
    const next = this.current;
    if (next === this.active || this.drag?.moved) return;
    this.active = next;
    if (!next || !this.edges || reducedMotion.matches || document.hidden) {
      this.jump();
      return;
    }
    this.flowTo(this.box(next));
  }

  /**
   * Work the whole spring out first and hand it to the browser as one transform
   * animation. It then runs on the compositor and stays smooth while the page redraws.
   */
  flowTo(box) {
    this.stop();
    this.target = box;
    this.setBase(box);
    const samples = [this.edges.map((e) => ({ ...e }))];
    const settled = () =>
      Math.abs(this.edges[0].v) + Math.abs(this.edges[1].v) < 3 &&
      Math.abs(this.edges[0].x - box.start) < 0.3 &&
      Math.abs(this.edges[1].x - box.start - box.size) < 0.3;
    for (let i = 0; i < 150 && !settled(); i++) {
      this.step(FRAME, LEAD, TRAIL);
      samples.push(this.edges.map((e) => ({ ...e })));
    }
    const end = [{ x: box.start, v: 0 }, { x: box.start + box.size, v: 0 }];
    samples.push(end);
    const anim = this.pill.animate(
      samples.map((edges) => ({ transform: this.shape(edges) })),
      { duration: samples.length * FRAME * 1000, easing: 'linear' }
    );
    this.edges = end;
    this.pill.style.transform = this.shape(end);
    this.root.classList.add('is-flowing');
    const flow = { anim, samples };
    this.flow = flow;
    anim.onfinish = () => {
      if (this.flow !== flow) return;
      this.flow = null;
      this.root.classList.remove('is-flowing');
    };
  }

  /** While a finger is down the target keeps moving, so this part runs per frame */
  chase() {
    if (this.frame) return;
    this.last = performance.now();
    const loop = (now) => {
      this.frame = requestAnimationFrame(loop);
      let dt = Math.min(0.05, Math.max(0.001, (now - this.last) / 1000));
      this.last = now;
      for (; dt > 0; dt -= FRAME) this.step(Math.min(dt, FRAME), DRAG_LEAD, DRAG_TRAIL);
      this.pill.style.transform = this.shape(this.edges);
    };
    this.frame = requestAnimationFrame(loop);
  }

  step(dt, lead, trail) {
    const goals = [this.target.start, this.target.start + this.target.size];
    const forward = goals[0] + goals[1] > this.edges[0].x + this.edges[1].x;
    for (let i = 0; i < 2; i++) {
      this.edges.forEach((edge, j) => {
        const { k, c } = (j === 1) === forward ? lead : trail;
        edge.v += (k * (goals[j] - edge.x) - c * edge.v) * (dt / 2);
        edge.x += edge.v * (dt / 2);
      });
      // Edges never cross
      const min = this.target.size * 0.6;
      if (this.edges[1].x - this.edges[0].x < min) {
        const mid = (this.edges[0].x + this.edges[1].x) / 2;
        this.edges[0].x = mid - min / 2;
        this.edges[1].x = mid + min / 2;
      }
    }
  }

  /** Transform that fits the pill between two edges */
  shape([a, b]) {
    const { size, cross, thick } = this.base;
    const along = (b.x - a.x) / size;
    // Stretching makes the drop thinner, squeezing makes it fatter
    const across = Math.max(0.82, Math.min(1.06, 1 - (along - 1) * 0.16));
    const c = cross + (thick * (1 - across)) / 2;
    const n = (v) => v.toFixed(3);
    return this.vertical
      ? `translate3d(${n(c)}px, ${n(a.x)}px, 0) scale(${n(across)}, ${n(along)})`
      : `translate3d(${n(a.x)}px, ${n(c)}px, 0) scale(${n(along)}, ${n(across)})`;
  }

  onDown(e) {
    if (e.button !== 0 || !e.isPrimary || !this.edges || this.vertical) return;
    if (!e.target.closest || !this.items.includes(e.target.closest('button'))) return;
    this.swallowClick = false;
    this.drag = { id: e.pointerId, x: e.clientX, moved: false };
    this.root.classList.add('is-pressed');
  }

  onMove(e) {
    const d = this.drag;
    if (!d || e.pointerId !== d.id) return;
    if (!d.moved) {
      if (Math.abs(e.clientX - d.x) < DRAG_START) return;
      d.moved = true;
      this.stop();
      this.root.setPointerCapture(e.pointerId);
      this.root.classList.add('is-flowing');
    }
    const size = this.box(this.active).size;
    const first = this.box(this.items[0]);
    const last = this.box(this.items[this.items.length - 1]);
    const x = e.clientX - this.root.getBoundingClientRect().left - this.root.clientLeft - size / 2;
    const min = first.start;
    const max = last.start + last.size - size;
    // A little give past the ends
    const start = x < min ? min - Math.min(8, (min - x) * 0.15) : x > max ? max + Math.min(8, (x - max) * 0.15) : x;
    this.target = { ...this.box(this.active), start };
    if (reducedMotion.matches) {
      this.land(this.target);
    } else {
      this.chase();
    }
    const near = this.nearest(start + size / 2);
    this.items.forEach((item) => item.classList.toggle('liquid-near', item === near));
  }

  nearest(center) {
    let best = null;
    let gap = Infinity;
    for (const item of this.items) {
      const b = this.box(item);
      const d = Math.abs(b.start + b.size / 2 - center);
      if (d < gap) [best, gap] = [item, d];
    }
    return best;
  }

  onUp(e) {
    const d = this.drag;
    if (!d || e.pointerId !== d.id) return;
    const moved = d.moved;
    const pick = moved ? this.nearest(this.target.start + this.target.size / 2) : null;
    this.release();
    if (!moved) return;
    if (pick && pick !== this.active) pick.click();
    else this.settle();
    this.swallowClick = true;
    setTimeout(() => { this.swallowClick = false; }, 60);
  }

  cancel() {
    if (!this.drag) return;
    const moved = this.drag.moved;
    this.release();
    if (moved) this.settle();
  }

  settle() {
    if (reducedMotion.matches) this.jump();
    else this.flowTo(this.box(this.active));
  }

  release() {
    this.drag = null;
    this.root.classList.remove('is-pressed');
    this.items.forEach((item) => item.classList.remove('liquid-near'));
  }
}

export function initLiquid() {
  document.querySelectorAll('.nav-glass').forEach((el) => new LiquidSwitch(el, '[data-nav]'));
  document.querySelectorAll('.tabs').forEach((el) => new LiquidSwitch(el, '.tab'));
  // Lifting the finger outside the switch
  window.addEventListener('blur', () => document.querySelectorAll('.liquid.is-pressed').forEach((el) => el.dispatchEvent(new PointerEvent('pointercancel'))));
}
