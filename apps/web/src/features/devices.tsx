import { moteText } from '@mote/shared/i18n';
import { useEffect, useRef, useState } from 'react';
import { type Api, type Device } from '../api';
import { resources } from '../resource-cache';
import type { PageEntry } from './types';

const syncModes = {
    realtime: '实时同步',
    interval: '定时同步',
    batch: '批量同步',
    manual: '手动同步',
} as const;

export function DeviceSettings({ api, report, syncMode, connectionIds, onRevoked }: {
    api: Api;
    report?: Device;
    syncMode?: NonNullable<Device['sync']>['mode'];
    connectionIds: readonly string[];
    onRevoked: () => void;
}) {
    const [review, setReview] = useState<readonly string[]>();
    const [removing, setRemoving] = useState(false);
    const [failed, setFailed] = useState(false);
    const request = useRef<AbortController>(null);
    useEffect(() => () => request.current?.abort(), [api]);

    async function revoke(ids: readonly string[]) {
        if (request.current) return;
        const controller = new AbortController();
        request.current = controller;
        setRemoving(true);
        setFailed(false);
        try {
            for (const id of ids) {
                controller.signal.throwIfAborted();
                await api.request('/api/connections/' + encodeURIComponent(id), {
                    method: 'DELETE', signal: controller.signal,
                });
            }
            if (!controller.signal.aborted) onRevoked();
        } catch {
            if (!controller.signal.aborted) setFailed(true);
        } finally {
            resources(api).invalidate(key => key === '/api/connections' || key === '/api/connections/services');
            request.current = null;
            if (!controller.signal.aborted) {
                setRemoving(false);
                setReview(undefined);
            }
        }
    }

    const mode = report?.sync?.mode ?? syncMode;
    return <div className="device-settings">
        <dl>
            <dt>{moteText('同步方式')}</dt>
            <dd>{mode ? moteText(syncModes[mode]) : moteText('未上报')}</dd>
        </dl>
        <p className="field-note">{moteText('在设备上暂停采集或更改同步方式。')}</p>
        {failed && <p className="notice error" role="alert">{moteText('操作失败')}</p>}
        {review ? <>
            <p>{moteText('移除后停止同步，已归档资料保留。')}</p>
            <div className="button-row">
                <button className="button subtle" type="button" disabled={removing} onClick={() => setReview(undefined)}>{moteText('取消')}</button>
                <button className="button danger" type="button" disabled={removing} onClick={() => void revoke(review)}>
                    {removing ? moteText('正在撤销…') : moteText('确认移除')}
                </button>
            </div>
        </> : connectionIds.length > 0 && <button className="button" type="button" onClick={() => {
            setFailed(false);
            setReview([...connectionIds]);
        }}>{failed ? moteText('重试') : moteText('移除设备')}</button>}
    </div>;
}

/** Device settings open from the Library source bar; the old page no longer exists. */
export const pages: PageEntry[] = [];
