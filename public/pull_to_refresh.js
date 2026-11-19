// public/pull_to_refresh.js — Smooth touch pull-to-refresh for mobile screens
(function initPullToRefresh() {
  if (typeof window === 'undefined') return;

  function setup() {
    // Only activate on mobile / small touch screens
    if (window.innerWidth >= 1024) return;

    // Avoid duplicate initialization
    if (document.getElementById('planckPullRefreshIndicator')) return;

    // Inject spinning keyframe if not present
    if (!document.getElementById('planckPtrKeyframes')) {
      const style = document.createElement('style');
      style.id = 'planckPtrKeyframes';
      style.textContent = `
        @keyframes planckPtrSpin {
          0% { transform: rotate(0deg); }
          100% { transform: rotate(360deg); }
        }
      `;
      document.head.appendChild(style);
    }

    // Create pull indicator UI
    const indicator = document.createElement('div');
    indicator.id = 'planckPullRefreshIndicator';
    indicator.style.cssText = `
      position: fixed;
      top: -70px;
      left: 50%;
      transform: translateX(-50%);
      z-index: 999999;
      display: flex;
      align-items: center;
      gap: 8px;
      background: rgba(15, 23, 42, 0.95);
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
      border: 1px solid rgba(99, 102, 241, 0.5);
      color: #f1f5f9;
      padding: 8px 16px;
      border-radius: 9999px;
      font-size: 12px;
      font-weight: 700;
      letter-spacing: -0.01em;
      box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.7), 0 0 15px rgba(99, 102, 241, 0.35);
      pointer-events: none;
      transition: top 0.15s cubic-bezier(0.2, 0.8, 0.2, 1), opacity 0.15s ease-out, border-color 0.2s ease;
      opacity: 0;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    `;
    indicator.innerHTML = `
      <svg id="planckPullRefreshIcon" style="width: 15px; height: 15px; transition: transform 0.15s cubic-bezier(0.4, 0, 0.2, 1); stroke: #818cf8; shrink: 0;" viewBox="0 0 24 24" fill="none" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/>
      </svg>
      <span id="planckPullRefreshText">Pull to refresh</span>
    `;
    document.body.appendChild(indicator);

    let startY = 0;
    let startX = 0;
    let isPulling = false;
    let pullDistance = 0;
    const PULL_THRESHOLD = 70;

    function getScrollTop(el) {
      let cur = el;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        if (cur.scrollTop && cur.scrollTop > 0) return cur.scrollTop;
        cur = cur.parentElement;
      }
      return window.scrollY || document.documentElement.scrollTop || 0;
    }

    window.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      const touch = e.touches[0];
      const scrollPos = getScrollTop(e.target);
      if (scrollPos > 6) return;

      startY = touch.clientY;
      startX = touch.clientX;
      isPulling = false;
      pullDistance = 0;
    }, { passive: true });

    window.addEventListener('touchmove', (e) => {
      if (startY === 0 || e.touches.length !== 1) return;
      const touch = e.touches[0];
      const deltaY = touch.clientY - startY;
      const deltaX = Math.abs(touch.clientX - startX);

      // Verify user is pulling down from top of scrollable context
      if (deltaY > 15 && deltaY > deltaX * 1.2 && getScrollTop(e.target) <= 2) {
        isPulling = true;
        // Rubber-band resistance curve
        pullDistance = Math.min(deltaY * 0.42, 105);
        
        indicator.style.opacity = '1';
        indicator.style.top = `${Math.max(12, pullDistance - 40)}px`;

        const icon = document.getElementById('planckPullRefreshIcon');
        const text = document.getElementById('planckPullRefreshText');

        if (pullDistance >= PULL_THRESHOLD) {
          if (icon) icon.style.transform = 'rotate(180deg)';
          if (text) text.textContent = 'Release to refresh';
          indicator.style.borderColor = 'rgba(52, 211, 153, 0.8)';
          indicator.style.boxShadow = '0 10px 25px -5px rgba(0, 0, 0, 0.7), 0 0 20px rgba(52, 211, 153, 0.4)';
        } else {
          const deg = (pullDistance / PULL_THRESHOLD) * 180;
          if (icon) icon.style.transform = `rotate(${deg}deg)`;
          if (text) text.textContent = 'Pull to refresh';
          indicator.style.borderColor = 'rgba(99, 102, 241, 0.5)';
          indicator.style.boxShadow = '0 10px 25px -5px rgba(0, 0, 0, 0.7), 0 0 15px rgba(99, 102, 241, 0.35)';
        }
      }
    }, { passive: true });

    window.addEventListener('touchend', () => {
      if (!isPulling) {
        startY = 0;
        return;
      }
      isPulling = false;
      startY = 0;

      if (pullDistance >= PULL_THRESHOLD) {
        const text = document.getElementById('planckPullRefreshText');
        const icon = document.getElementById('planckPullRefreshIcon');
        if (text) text.textContent = 'Refreshing...';
        if (icon) {
          icon.style.animation = 'planckPtrSpin 0.6s linear infinite';
          icon.style.stroke = '#34d399';
        }
        indicator.style.top = '16px';
        setTimeout(() => {
          window.location.reload();
        }, 280);
      } else {
        indicator.style.top = '-70px';
        indicator.style.opacity = '0';
      }
    }, { passive: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', setup);
  } else {
    setup();
  }
})();
