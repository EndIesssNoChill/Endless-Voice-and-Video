// Neon purple bubbles drifting + bouncing in the background.
// Pure canvas, self-contained, no interaction with app logic.
(function () {
  const canvas = document.getElementById('bubbleCanvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');

  let W = 0, H = 0, dpr = Math.min(window.devicePixelRatio || 1, 2);

  function resize() {
    W = canvas.clientWidth;
    H = canvas.clientHeight;
    canvas.width  = W * dpr;
    canvas.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  window.addEventListener('resize', resize);

  // Neon palette (purples + a hint of cyan)
  const COLORS = [
    [180, 102, 255],  // purple
    [124, 92, 255],   // violet
    [200, 120, 255],  // light purple
    [120, 90, 255],   // indigo
    [34, 211, 238],   // cyan accent (rare)
  ];

  const BUBBLE_COUNT = 16;
  const bubbles = [];

  function rand(min, max) { return Math.random() * (max - min) + min; }

  function makeBubble() {
    // Mix of big, medium, small
    const sizeRoll = Math.random();
    const r = sizeRoll < 0.25 ? rand(70, 120)   // big
            : sizeRoll < 0.65 ? rand(35, 70)     // medium
            :                   rand(12, 35);    // small
    const color = Math.random() < 0.85
      ? COLORS[Math.floor(Math.random() * 4)]    // mostly purple
      : COLORS[4];                               // occasional cyan
    return {
      x: rand(0, 100), y: rand(0, 100),          // % positions, resolved each frame
      r,
      vx: rand(-0.04, 0.04),                      // slow drift (% of width per frame)
      vy: rand(-0.04, 0.04),
      color,
      alpha: rand(0.18, 0.40),
    };
  }

  function init() {
    bubbles.length = 0;
    for (let i = 0; i < BUBBLE_COUNT; i++) bubbles.push(makeBubble());
  }

  function draw() {
    ctx.clearRect(0, 0, W, H);
    ctx.globalCompositeOperation = 'lighter'; // additive = glowy where they overlap

    for (const b of bubbles) {
      // Move (positions stored as percentages so it scales with window)
      b.x += b.vx;
      b.y += b.vy;

      // Bounce off edges (with margin so they don't clip hard)
      const mx = (b.r / W) * 100;
      const my = (b.r / H) * 100;
      if (b.x < mx)        { b.x = mx;        b.vx *= -1; }
      if (b.x > 100 - mx)  { b.x = 100 - mx;  b.vx *= -1; }
      if (b.y < my)        { b.y = my;        b.vy *= -1; }
      if (b.y > 100 - my)  { b.y = 100 - my;  b.vy *= -1; }

      const px = (b.x / 100) * W;
      const py = (b.y / 100) * H;
      const [r, g, bl] = b.color;

      const grad = ctx.createRadialGradient(px, py, 0, px, py, b.r);
      grad.addColorStop(0,   `rgba(${r},${g},${bl},${b.alpha})`);
      grad.addColorStop(0.5, `rgba(${r},${g},${bl},${b.alpha * 0.35})`);
      grad.addColorStop(1,   `rgba(${r},${g},${bl},0)`);

      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(px, py, b.r, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.globalCompositeOperation = 'source-over';
    requestAnimationFrame(draw);
  }

  resize();
  init();
  draw();
})();
