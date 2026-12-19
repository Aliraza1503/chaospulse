export interface WsMessage<T = unknown> {
  event: string;
  payload: T;
  tsMs: number;
}

export class ChaosSocket {
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private closedManually = false;
  private listeners = new Set<(msg: WsMessage) => void>();
  private statusListeners = new Set<(connected: boolean) => void>();

  private getUrl(): string {
    const custom = import.meta.env.VITE_WS_URL as string | undefined;
    if (custom) return custom;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/ws`;
  }

  connect(): void {
    this.closedManually = false;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const socket = new WebSocket(this.getUrl());
    this.ws = socket;

    socket.onopen = () => {
      for (const fn of this.statusListeners) fn(true);
    };

    socket.onmessage = (ev) => {
      try {
        const parsed = JSON.parse(String(ev.data)) as WsMessage;
        for (const fn of this.listeners) fn(parsed);
      } catch {
        // ignore malformed frames
      }
    };

    socket.onclose = () => {
      for (const fn of this.statusListeners) fn(false);
      if (!this.closedManually) {
        this.reconnectTimer = window.setTimeout(() => this.connect(), 2000);
      }
    };

    socket.onerror = () => {
      socket.close();
    };
  }

  disconnect(): void {
    this.closedManually = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ws?.close();
    this.ws = null;
  }

  subscribe(fn: (msg: WsMessage) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onStatusChange(fn: (connected: boolean) => void): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }
}
