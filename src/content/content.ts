import { diagnostics } from './diagnostics';
import { FabManager } from './fab';
import { detectPage } from './fanbox/api';

let fabManager: FabManager | null = null;

function updateFab() {
  const pageType = detectPage(window.location.href);
  if (pageType) {
    if (!fabManager) {
      fabManager = new FabManager();
    }
    fabManager.show(pageType);
  } else {
    fabManager?.hide();
  }
}

diagnostics.start();

// 初回実行
updateFab();

// ページを読み直さない移動も追う。history の関数は差し替えない。content script は ISOLATED world で動き、
// 差し替えてもページの呼び出しには届かない
navigation.addEventListener('currententrychange', updateFab);
