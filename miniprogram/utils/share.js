// Always share the public entry point and a fixed cover, even from private event pages.
function shareApp() {
  return {
    title: '城市飞奔 · 线上管理系统',
    path: '/pages/login/login',
    imageUrl: '/images/share-card.png',
  };
}

module.exports = { shareApp };
