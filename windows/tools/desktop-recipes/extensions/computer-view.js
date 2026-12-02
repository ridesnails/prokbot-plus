
// Appended to the original 1.6.0 Computer settings module; tt, it, Ne and W are its
// section, row, button and type styles. The Host page manages the Bot's computer.
function GrokRemoteDesktop() {
  return (0, Q.jsx)(tt, { anchorId: 'bot-computer', title: grokText('远程桌面', 'Remote desktop'), children: (0, Q.jsx)(it, {
    anchorId: null, label: grokText('Bot 的运行环境', 'Where your Bot runs'), variant: 'card',
    children: (0, Q.jsx)(Ne, { onClick: () => window.localBot.openManagement(), size: 'md', style: W.sm, type: 'button', variant: 'secondary', children: grokText('管理', 'Manage') }),
  }) });
}
