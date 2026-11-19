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

    // Create pull indicator UI (Clean native spinner without text or neon glow)
    const indicator = document.createElement('div');
    indicator.id = 'planckPullRefreshIndicator';
    indicator.style.cssText = `
      position: fixed;
      top: -60px;
      left: 50%;
      transform: translateX(-50%);
      z-index: 999999;
      display: flex;
      align-items: center;
      justify-content: center;
      background: #0f172a;
      border: 1px solid #334155;
      color: #94a3b8;
      width: 38px;
      height: 38px;
      border-radius: 9999px;
      box-shadow: 0 4px 14px rgba(0, 0, 0, 0.4);
      pointer-events: none;
      transition: top 0.15s cubic-bezier(0.2, 0.8, 0.2, 1), opacity 0.15s ease-out;
      opacity: 0;
    `;
    indicator.innerHTML = `
      <svg id="planckPullRefreshIcon" style="width: 18px; height: 18px; transition: transform 0.15s cubic-bezier(0.4, 0, 0.2, 1); stroke: #94a3b8; shrink: 0;" viewBox="0 0 24 24" fill="none" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/>
      </svg>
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
        pullDistance = Math.min(deltaY * 0.42, 95);
        
        indicator.style.opacity = '1';
        indicator.style.top = `${Math.max(12, pullDistance - 36)}px`;

        const icon = document.getElementById('planckPullRefreshIcon');

        if (pullDistance >= PULL_THRESHOLD) {
          if (icon) {
            icon.style.transform = 'rotate(180deg)';
            icon.style.stroke = '#38bdf8';
          }
          indicator.style.borderColor = '#38bdf8';
        } else {
          const deg = (pullDistance / PULL_THRESHOLD) * 180;
          if (icon) {
            icon.style.transform = `rotate(${deg}deg)`;
            icon.style.stroke = '#94a3b8';
          }
          indicator.style.borderColor = '#334155';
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
        const icon = document.getElementById('planckPullRefreshIcon');
        if (icon) {
          icon.style.animation = 'planckPtrSpin 0.6s linear infinite';
          icon.style.stroke = '#38bdf8';
        }
        indicator.style.top = '16px';
        setTimeout(() => {
          window.location.reload();
        }, 250);
      } else {
        indicator.style.top = '-60px';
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
