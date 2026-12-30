import type { PageType } from './fanbox/api';
import { OverlayController } from './overlay';
import { createIcon } from './panel-parts';
import { SHADOW_ROOT_MODE } from './test-hooks';

const FAB_STYLES = `
  :host {
    all: initial;
    position: fixed;
    bottom: 24px;
    right: 24px;
    /* 開いているパネルより後ろに置く。パネルは画面の隅へも動かせるので、前に置くと中のボタンを覆う */
    z-index: 2147483646;
  }
  button {
    all: unset;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 56px;
    height: 56px;
    border-radius: 50%;
    background: #1f75bc;
    color: #fff;
    cursor: pointer;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.24);
    transition: background 0.2s;
    box-sizing: border-box;
  }
  button:hover {
    background: #185182;
  }
  button:focus-visible {
    outline: 2px solid #1f75bc;
    outline-offset: 2px;
  }
`;

export class FabManager {
  private fabHost: HTMLElement | null = null;
  private fabShadow: ShadowRoot | null = null;
  private overlayController: OverlayController | null = null;
  private overlayHost: HTMLElement;

  constructor() {
    this.overlayHost = document.createElement('div');
    this.overlayHost.id = 'fanbox-downloader-ext-overlay';
    document.body.appendChild(this.overlayHost);
    this.overlayController = new OverlayController(this.overlayHost);
  }

  show(pageType: PageType) {
    if (!pageType) {
      this.hide();
      return;
    }
    this.overlayController?.setPageType(pageType);
    if (!this.fabHost) {
      this.fabHost = document.createElement('div');
      this.fabHost.id = 'fanbox-downloader-ext-fab';
      this.fabShadow = this.fabHost.attachShadow({ mode: SHADOW_ROOT_MODE });

      const style = document.createElement('style');
      style.textContent = FAB_STYLES;
      this.fabShadow.appendChild(style);

      const button = document.createElement('button');
      button.appendChild(createIcon('download'));
      button.title = 'FANBOX Downloader を開く';
      button.addEventListener('click', () => {
        this.overlayController?.showPanel();
      });
      this.fabShadow.appendChild(button);
      document.body.appendChild(this.fabHost);
    }
  }

  hide() {
    this.overlayController?.leavePage();
    if (this.fabHost) {
      this.fabHost.remove();
      this.fabHost = null;
      this.fabShadow = null;
    }
  }

  destroy() {
    this.hide();
    this.overlayHost.remove();
  }
}
