import { ErrorMessage } from '@self-healing-bbs/web-shared';
import { Component } from 'react';
import type { ReactNode } from 'react';

interface Props {
  onError: () => void;
  children: ReactNode;
}

/** 描画の失敗を画面の中に留め、header は残す。 */
export class ErrorBoundary extends Component<Props, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch() {
    this.props.onError();
  }

  override render() {
    // 例外の内容は画面に出さない
    return this.state.failed ? <ErrorMessage error={null} /> : this.props.children;
  }
}
