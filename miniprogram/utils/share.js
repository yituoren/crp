// Always share the public entry point and a fixed cover, even from private event pages.
function shareApp() {
  return {
    title: '城市飞奔 · 线上管理系统',
    path: '/pages/login/login',
    imageUrl: '/images/share-card.png',
  };
}

function showShareMenu() {
  wx.showShareMenu({
    menus: ['shareAppMessage'],
    fail: (err) => console.warn('showShareMenu failed', err.errMsg),
  });
}

module.exports = { shareApp, showShareMenu };
