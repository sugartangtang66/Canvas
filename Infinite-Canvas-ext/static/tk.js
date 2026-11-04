(function () {
  const badge = document.getElementById('healthBadge');
  const status = document.getElementById('statusText');

  fetch('/api/tk/health', { cache: 'no-store' })
    .then((response) => response.json())
    .then((payload) => {
      const ready = payload?.ok && payload?.data?.status === 'ready';
      badge.textContent = ready ? '服务已就绪' : '需要配置';
      badge.dataset.state = ready ? 'ready' : 'pending';
      status.textContent = ready
        ? 'TK 独立扩展已连接，等待接入商品、账号和发布模块。'
        : 'TK 扩展已加载，但仍需要完成配置。';
    })
    .catch(() => {
      badge.textContent = '连接失败';
      badge.dataset.state = 'error';
      status.textContent = '无法连接 TK 扩展服务。';
    });
}());

