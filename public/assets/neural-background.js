(() => {
  const canvas = document.getElementById('neural-canvas');
  if (!canvas || canvas.dataset.neuralBackgroundReady === 'true') return;

  canvas.dataset.neuralBackgroundReady = 'true';

  const ctx = canvas.getContext('2d');
  const enablePointerPull = canvas.dataset.neuralPointer !== 'false';
  const enableAttractors = canvas.dataset.neuralAttractors !== 'false';
  const nodes = [];
  const pointer = { x: 0, y: 0, active: false };
  const attractor = {
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    frameLeft: 0,
    frameTop: 0,
    frameWidth: 0,
    frameHeight: 0,
    frameRadius: 18,
    influence: 290,
    active: false,
    element: null
  };
  let width = 0;
  let height = 0;
  let animationFrame = 0;
  let paused = false;

  function resize() {
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.floor(width * ratio);
    canvas.height = Math.floor(height * ratio);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    seedNodes();

    if (attractor.active && attractor.element) {
      syncAttractor(attractor.element);
    }
  }

  function seedNodes() {
    const target = Math.min(42, Math.max(20, Math.floor((width * height) / 40000)));
    while (nodes.length < target) {
      nodes.push(makeNode(Math.random() * width, Math.random() * height));
    }
    while (nodes.length > target) {
      nodes.pop();
    }
    for (const node of nodes) {
      node.x = Math.min(width, node.x);
      node.y = Math.min(height, node.y);
    }
  }

  function makeNode(x, y) {
    const angle = Math.random() * Math.PI * 2;
    const speed = 0.12 + Math.random() * 0.34;
    const frameDirection = Math.random() > 0.5 ? 1 : -1;
    return {
      x,
      y,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      angle,
      speed,
      turn: Math.random() * Math.PI * 2,
      radius: 1.4 + Math.random() * 1.6,
      pulse: Math.random() * Math.PI * 2,
      frameProgress: Math.random(),
      frameDirection,
      frameSpeed: (Math.random() * 0.0014 + 0.0012) * frameDirection,
      frameOrbiting: false
    };
  }

  function tick() {
    if (paused) return;
    ctx.clearRect(0, 0, width, height);

    if (enableAttractors && attractor.active && attractor.element) {
      syncAttractor(attractor.element);
      drawAttractorFrame();
    }

    updateNodes();
    const visibleNodes = nodes.filter((node) => !isNodeHiddenByAttractor(node));
    drawConnections(visibleNodes);
    drawFrameConnections(visibleNodes);
    drawNodes(visibleNodes);

    animationFrame = requestAnimationFrame(tick);
  }

  function updateNodes() {
    for (const node of nodes) {
      node.pulse += 0.015;
      node.turn += 0.006;
      node.angle += Math.sin(node.turn) * 0.0009;

      const driftX = Math.cos(node.angle) * node.speed;
      const driftY = Math.sin(node.angle) * node.speed;
      node.vx += (driftX - node.vx) * 0.018;
      node.vy += (driftY - node.vy) * 0.018;

      if (enableAttractors && attractor.active) {
        applyFrameOrbit(node);
      } else {
        node.frameOrbiting = false;
      }

      if (enablePointerPull && !attractor.active && pointer.active) {
        applyPointerPull(node);
      }

      const speed = Math.hypot(node.vx, node.vy);
      const maxSpeed = attractor.active ? 1.34 : 1.15;
      if (speed > maxSpeed) {
        node.vx = (node.vx / speed) * maxSpeed;
        node.vy = (node.vy / speed) * maxSpeed;
      }

      node.x += node.vx;
      node.y += node.vy;

      if (node.x < -20) node.x = width + 20;
      if (node.x > width + 20) node.x = -20;
      if (node.y < -20) node.y = height + 20;
      if (node.y > height + 20) node.y = -20;
    }
  }

  function applyPointerPull(node) {
    const dx = pointer.x - node.x;
    const dy = pointer.y - node.y;
    const distance = Math.hypot(dx, dy) || 1;
    if (distance >= attractor.influence) return;

    const force = Math.pow(1 - distance / attractor.influence, 1.35) * 0.018;
    node.vx += (dx / distance) * force;
    node.vy += (dy / distance) * force;
  }

  function applyFrameOrbit(node) {
    const nearestProgress = progressNearFrame(node.x, node.y);
    const nearest = pointOnFrame(nearestProgress);
    const distanceFromFrame = Math.hypot(node.x - nearest.x, node.y - nearest.y);
    const releaseDistance = attractor.influence + 90;

    if (!node.frameOrbiting && distanceFromFrame > attractor.influence) {
      return;
    }

    if (node.frameOrbiting && distanceFromFrame > releaseDistance) {
      node.frameOrbiting = false;
      return;
    }

    if (!node.frameOrbiting) {
      node.frameProgress = nearestProgress;
      node.frameOrbiting = true;
    }

    node.frameProgress = (node.frameProgress + node.frameSpeed + 1) % 1;

    const target = pointOnFrame(node.frameProgress);
    const dx = target.x - node.x;
    const dy = target.y - node.y;
    const targetDistance = Math.hypot(dx, dy) || 1;
    const closeness = Math.max(0, 1 - distanceFromFrame / attractor.influence);
    const pull = 0.018 + closeness * 0.03;

    node.vx += (dx / targetDistance) * pull + dx * 0.0032;
    node.vy += (dy / targetDistance) * pull + dy * 0.0032;

    if (targetDistance < 54) {
      node.vx *= 0.91;
      node.vy *= 0.91;
    }
  }

  function isNodeHiddenByAttractor(node) {
    if (!enableAttractors || !attractor.active || !attractor.element) return false;

    const insideElement =
      node.x > attractor.left &&
      node.x < attractor.left + attractor.width &&
      node.y > attractor.top &&
      node.y < attractor.top + attractor.height;

    if (insideElement) return true;

    const inset = Math.min(24, Math.max(12, attractor.frameRadius));
    const insideFrame =
      node.x > attractor.frameLeft + inset &&
      node.x < attractor.frameLeft + attractor.frameWidth - inset &&
      node.y > attractor.frameTop + inset &&
      node.y < attractor.frameTop + attractor.frameHeight - inset;

    if (!insideFrame) return false;

    const nearest = nearestFramePoint(node.x, node.y);
    return Math.hypot(node.x - nearest.x, node.y - nearest.y) > 18;
  }

  function drawConnections(visibleNodes) {
    for (let i = 0; i < visibleNodes.length; i += 1) {
      for (let j = i + 1; j < visibleNodes.length; j += 1) {
        const a = visibleNodes[i];
        const b = visibleNodes[j];
        const distance = Math.hypot(a.x - b.x, a.y - b.y);
        if (distance > 120) continue;
        const opacity = (1 - distance / 120) * 0.14;
        ctx.strokeStyle = `rgba(255, 255, 255, ${opacity})`;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }
    }
  }

  function drawFrameConnections(visibleNodes) {
    if (!attractor.active) return;

    for (const node of visibleNodes) {
      if (!node.frameOrbiting) continue;

      const framePoint = nearestFramePoint(node.x, node.y);
      const frameDistance = Math.hypot(node.x - framePoint.x, node.y - framePoint.y);
      if (frameDistance >= 72) continue;

      const alpha = (1 - frameDistance / 72) * 0.2;
      ctx.strokeStyle = `rgba(255, 255, 255, ${alpha})`;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(node.x, node.y);
      ctx.lineTo(framePoint.x, framePoint.y);
      ctx.stroke();
    }
  }

  function drawNodes(visibleNodes) {
    for (const node of visibleNodes) {
      const glow = 0.48 + Math.sin(node.pulse) * 0.18;
      ctx.beginPath();
      ctx.fillStyle = `rgba(255, 255, 255, ${0.2 + glow * 0.12})`;
      ctx.arc(node.x, node.y, node.radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.fillStyle = `rgba(255, 255, 255, ${0.035 + glow * 0.035})`;
      ctx.arc(node.x, node.y, node.radius * 2.4, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  function syncAttractor(element) {
    const rect = element.getBoundingClientRect();
    const padding = Number(element.dataset.attractorPadding || 16);
    const framePadding = Number.isFinite(padding) ? Math.max(6, Math.min(24, padding)) : 16;
    attractor.left = rect.left;
    attractor.top = rect.top;
    attractor.width = rect.width;
    attractor.height = rect.height;
    attractor.x = rect.left + rect.width / 2;
    attractor.y = rect.top + rect.height / 2;
    attractor.frameLeft = rect.left - framePadding;
    attractor.frameTop = rect.top - framePadding;
    attractor.frameWidth = rect.width + framePadding * 2;
    attractor.frameHeight = rect.height + framePadding * 2;
    attractor.frameRadius = Math.min(18, attractor.frameWidth / 2, attractor.frameHeight / 2);
  }

  function framePerimeter() {
    const straight = 2 * (attractor.frameWidth + attractor.frameHeight - 4 * attractor.frameRadius);
    const curves = Math.PI * 2 * attractor.frameRadius;
    return straight + curves;
  }

  function pointOnFrame(progress) {
    const x = attractor.frameLeft;
    const y = attractor.frameTop;
    const frameWidth = attractor.frameWidth;
    const frameHeight = attractor.frameHeight;
    const radius = attractor.frameRadius;
    const top = frameWidth - radius * 2;
    const side = frameHeight - radius * 2;
    const arc = Math.PI * radius / 2;
    let distance = ((progress % 1) + 1) % 1 * framePerimeter();

    if (distance <= top) {
      return { x: x + radius + distance, y };
    }
    distance -= top;

    if (distance <= arc) {
      const angle = -Math.PI / 2 + distance / radius;
      return {
        x: x + frameWidth - radius + Math.cos(angle) * radius,
        y: y + radius + Math.sin(angle) * radius
      };
    }
    distance -= arc;

    if (distance <= side) {
      return { x: x + frameWidth, y: y + radius + distance };
    }
    distance -= side;

    if (distance <= arc) {
      const angle = distance / radius;
      return {
        x: x + frameWidth - radius + Math.cos(angle) * radius,
        y: y + frameHeight - radius + Math.sin(angle) * radius
      };
    }
    distance -= arc;

    if (distance <= top) {
      return { x: x + frameWidth - radius - distance, y: y + frameHeight };
    }
    distance -= top;

    if (distance <= arc) {
      const angle = Math.PI / 2 + distance / radius;
      return {
        x: x + radius + Math.cos(angle) * radius,
        y: y + frameHeight - radius + Math.sin(angle) * radius
      };
    }
    distance -= arc;

    if (distance <= side) {
      return { x, y: y + frameHeight - radius - distance };
    }
    distance -= side;

    const angle = Math.PI + distance / radius;
    return {
      x: x + radius + Math.cos(angle) * radius,
      y: y + radius + Math.sin(angle) * radius
    };
  }

  function progressNearFrame(x, y) {
    let bestProgress = 0;
    let bestDistance = Infinity;
    const samples = 96;

    for (let i = 0; i < samples; i += 1) {
      const progress = i / samples;
      const point = pointOnFrame(progress);
      const dx = x - point.x;
      const dy = y - point.y;
      const distance = dx * dx + dy * dy;

      if (distance < bestDistance) {
        bestDistance = distance;
        bestProgress = progress;
      }
    }

    return bestProgress;
  }

  function nearestFramePoint(x, y) {
    return pointOnFrame(progressNearFrame(x, y));
  }

  function drawAttractorFrame() {
    const x = attractor.frameLeft;
    const y = attractor.frameTop;
    const frameWidth = attractor.frameWidth;
    const frameHeight = attractor.frameHeight;
    const radius = attractor.frameRadius;

    ctx.save();
    ctx.shadowBlur = 12;
    ctx.shadowColor = 'rgba(255, 255, 255, 0.22)';
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.24)';
    ctx.lineWidth = 1.2;
    ctx.setLineDash([10, 12]);

    if (ctx.roundRect) {
      ctx.beginPath();
      ctx.roundRect(x, y, frameWidth, frameHeight, radius);
      ctx.stroke();
    } else {
      ctx.strokeRect(x, y, frameWidth, frameHeight);
    }

    ctx.restore();
  }

  function clearAttractor(element) {
    if (attractor.element !== element) return;

    attractor.active = false;
    attractor.element = null;
    element.classList.remove('is-charging');

    for (const node of nodes) {
      node.frameOrbiting = false;
    }
  }

  function initAttractors() {
    if (!enableAttractors) return;

    document.querySelectorAll('[data-attractor]').forEach((element) => {
      const activate = () => {
        attractor.active = true;
        attractor.element = element;
        pointer.active = false;
        syncAttractor(element);
        element.classList.add('is-charging');
      };
      const deactivate = () => clearAttractor(element);

      element.addEventListener('pointerenter', activate);
      element.addEventListener('focus', activate);
      element.addEventListener('pointerleave', deactivate);
      element.addEventListener('blur', deactivate);
    });
  }

  window.addEventListener('resize', resize);
  window.addEventListener('pointermove', (event) => {
    if (!enablePointerPull) return;

    pointer.x = event.clientX;
    pointer.y = event.clientY;
    pointer.active = true;
  });
  window.addEventListener('pointerleave', () => {
    pointer.active = false;
  });
  window.addEventListener('pagehide', () => {
    paused = true;
    cancelAnimationFrame(animationFrame);
  });
  window.addEventListener('pageshow', () => {
    if (paused) {
      paused = false;
      resize();
      tick();
    }
  });

  resize();
  initAttractors();
  tick();
})();
