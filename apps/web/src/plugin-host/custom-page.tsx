/** Custom plugin page loader.
 *
 * Every entry runs in an opaque-origin sandbox. Pages receive one MessagePort
 * only after their first entry load; the port carries the nonce-bound RPC
 * envelope and dies on navigation or unmount. No host API object or connection
 * credential is exposed to the frame. */
import React, {useEffect, useRef} from 'react';
import {CustomPageBridge, bridgeContractVersion, type BridgeInvoker} from './custom-page-bridge';

export interface CustomPageProps {
  /** Trusted resolved entry document (already parsed package content). Used
   * only when `entryUrl` is absent — it inherits the host script policy, so
   * script-bearing entries must load through an isolated entryUrl. */
  readonly entryHtml?: string;
  /** Isolated resolved entry URL (dedicated plugin origin/route), required
   * for script-bearing pages; opaque origin keeps bridge-only reach. */
  readonly entryUrl?: string;
  readonly title: string;
  /** Bridge identity bound to the issued MessagePort. */
  readonly instanceId?: string;
  readonly nonce?: string;
  readonly documentKey?: string;
  readonly visible?: () => boolean;
  readonly declared?: readonly string[];
  readonly invoke?: BridgeInvoker;
  /** Reports the one live channel to the host mount owner: the bridge on
   * issuance and null when navigation, revocation or unmount closes it. */
  readonly onBridgeChange?: (bridge: CustomPageBridge | null) => void;
  readonly onNavigated?: () => void;
  readonly onRejected?: (reason: string) => void;
}

export function CustomPluginPage(props: CustomPageProps) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const bridgeRef = useRef<CustomPageBridge | null>(null);
  const navigatedRef = useRef(false);
  const bridged = Boolean(props.entryUrl && props.instanceId && props.nonce && props.documentKey && props.declared?.length && props.invoke && props.visible);

  useEffect(() => {
    if (!bridged) return;
    const frame = frameRef.current;
    if (!frame || navigatedRef.current) return;
    let channel: MessageChannel | null = null;
    let alive = true;
    let loads = 0;
    const closeChannel = () => {
      alive = false;
      bridgeRef.current?.revoke();
      bridgeRef.current = null;
      props.onBridgeChange?.(null);
      channel?.port1.close(); channel?.port2.close(); channel = null;
    };
    const onLoad = () => {
      if (!alive || navigatedRef.current || frameRef.current !== frame) return;
      loads++;
      if (loads > 1) {
        closeChannel();
        navigatedRef.current = true;
        props.onNavigated?.();
        return;
      }
      const source = frame.contentWindow;
      if (!source) return;
      // WindowProxy survives navigation, but its Location object does not.
      // Retaining this exact object fences a transferred old port as soon as
      // the replacement document commits, even before its load event.
      const documentLocation = source.location;
      const issued = new MessageChannel();
      channel = issued;
      const bridge = new CustomPageBridge({
        instanceId: props.instanceId!, nonce: props.nonce!, documentKey: props.documentKey!,
        generation: () => 1, visible: props.visible!,
        documentAlive: () => alive && frame.contentWindow === source && source.location === documentLocation,
        declared: props.declared!, invoke: props.invoke!,
        post: envelope => issued.port1.postMessage(envelope),
        onRejected: props.onRejected,
      });
      issued.port1.onmessage = event => { if (channel === issued) void bridge.accept(event); };
      issued.port1.start();
      bridgeRef.current = bridge;
      props.onBridgeChange?.(bridge);
      source.postMessage(
        {contractVersion: bridgeContractVersion, nonce: props.nonce, documentKey: props.documentKey, instanceId: props.instanceId, generation: 1, kind: 'channel'}, '*', [issued.port2]);
    };
    frame.addEventListener('load', onLoad);
    frame.src = props.entryUrl!;
    return () => {
      frame.removeEventListener('load', onLoad);
      closeChannel();
    };
  }, [props.instanceId, props.nonce, props.documentKey, props.entryUrl]);

  useEffect(() => { if (props.visible && bridgeRef.current) props.visible() ? bridgeRef.current.show() : bridgeRef.current.hide(); }, [props.visible && props.visible()]);

  // Opaque origin, script-only sandbox, no same-origin or top escape. RPC
  // mode binds src from its load-owning effect; render-only entries load
  // directly and never receive a port.
  return <iframe ref={frameRef} className="plugin-custom-page" title={props.title}
    sandbox="allow-scripts" referrerPolicy="no-referrer"
    {...(bridged ? {} : props.entryUrl ? {src: props.entryUrl} : {srcDoc: props.entryHtml ?? ''})}/>;
}
export {CustomPageBridge, bridgeContractVersion};
