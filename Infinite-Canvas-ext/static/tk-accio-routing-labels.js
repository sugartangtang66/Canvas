(() => {
  'use strict';

  const labels = {
    auto: {
      text: '自动路由档（Accio 选择执行模型）',
      title: 'Accio routing tier. The underlying model is selected by Accio.',
    },
    image_standard: {
      text: '标准路由档（Accio）',
      title: 'Accio standard routing tier; not a model-family name.',
    },
    image_pro: {
      text: '专业路由档（Accio）',
      title: 'Accio pro routing tier; not a model-family name.',
    },
    image_ultra: {
      text: '极致路由档（Accio）',
      title: 'Accio ultra routing tier; not a model-family name.',
    },
    'veo-3.1-fast-generate-001': {
      text: 'Google Veo 3.1 Fast · 文生/图生',
      title: 'Accio native Google Veo 3.1 Fast model.',
    },
    'happyhorse-1.0-t2v': {
      text: 'HappyHorse · 文生视频',
      title: 'Accio native HappyHorse text-to-video model.',
    },
    'happyhorse-1.0-i2v': {
      text: 'HappyHorse · 图生视频',
      title: 'Accio native HappyHorse image-to-video model.',
    },
    'happyhorse-1.0-r2v': {
      text: 'HappyHorse · 参考图生视频',
      title: 'Accio native HappyHorse reference-image-to-video model.',
    },
    'happyhorse-1.0-video-edit': {
      text: 'HappyHorse · 视频编辑',
      title: 'Accio native HappyHorse video-edit model.',
    },
    'gemini-omni-flash-preview': {
      text: 'Omni · 文生/图生/视频编辑',
      title: 'Accio native Omni model; video tasks use post-usage billing.',
    },
  };

  function updateAccioImageModelLabels() {
    document.querySelectorAll('.node[data-id] .generator-body').forEach((body) => {
      const provider = body.querySelector('.provider-select');
      const model = body.querySelector('.model-select');
      if (!provider || !model || provider.value !== 'accio-agent') return;

      model.querySelectorAll('option').forEach((option) => {
        const label = labels[option.value];
        if (!label) return;
        if (option.textContent !== label.text) option.textContent = label.text;
        if (option.title !== label.title) option.title = label.title;
      });
    });
  }

  let scheduled = false;
  function scheduleUpdate() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      updateAccioImageModelLabels();
    });
  }

  document.addEventListener('change', (event) => {
    if (event.target?.matches?.('.provider-select, .model-select')) scheduleUpdate();
  });
  new MutationObserver(scheduleUpdate).observe(document.documentElement, {
    childList: true,
    subtree: true,
  });
  scheduleUpdate();
})();
