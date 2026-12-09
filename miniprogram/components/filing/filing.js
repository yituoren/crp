const { BASE } = require('../../utils/config');
const portal = 'https://beian.miit.gov.cn/';
Component({
  data: { number: '' },
  lifetimes: {
    attached() {
      wx.request({
        url: BASE + '/api/wx/filing',
        success: ({ data }) => { if (data && data.number) this.setData({ number: data.number }); },
      });
    },
  },
  methods: {
    details() {
      const number = this.data.number;
      wx.showModal({
        title: '小程序备案',
        content: (number ? number + '\n' : '') + '可在浏览器打开工信部备案系统，按小程序名称查询。\n' + portal,
        confirmText: '复制网址',
        cancelText: '关闭',
        success: ({ confirm }) => { if (confirm) wx.setClipboardData({ data: portal }); },
      });
    },
  },
});
