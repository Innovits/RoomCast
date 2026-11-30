import React from 'react';

import {Role} from './api';
import {AnnotationOp} from './annotate';
import {ICEServer, IncomingMessage, Notice, OutgoingMessage, PauseMode, RoomInfo} from './message';
import {loadSettings, resolveCodecPlaceholder} from './settings';
import {urlWithSlash} from './url';

export type ConnectionStatus = 'connecting' | 'connected' | 'disconnected' | 'denied';

export interface ClientStream {
    id: string;
    peer_id: string;
    stream: MediaStream;
}

export interface RoomState {
    status: ConnectionStatus;
    error?: string;
    info?: RoomInfo;
    hostStream?: MediaStream;
    clientStreams: ClientStream[];
}

export interface UseRoom {
    state: RoomState;
    share: () => Promise<void>;
    stopShare: () => void;
    setName: (name: string) => void;
    send: (message: OutgoingMessage) => void;
    /** Freezes the displays or makes them black ('' continues); no new picture is sent meanwhile. */
    pause: (mode: PauseMode | '') => void;
}

export interface UseRoomOptions {
    /** Presenter code (role share) or display key (role view). */
    secret?: string;
    onNotice?: (notice: Notice) => void;
    onShareError?: (error: 'unsupported' | string) => void;
    /** Drawings from presenters (displays only). */
    onAnnotation?: (user: string, op: AnnotationOp) => void;
}

/** Close reasons with this prefix mean: wrong code/key or session ended; don't reconnect. */
const AUTH_PREFIX = 'auth: ';

const RECONNECT_DELAY = 3000;
/** How long a display waits for a presentation's picture before it reconnects. */
const CONNECT_TIMEOUT = 15_000;
/** How long a dropped connection may take to recover before the display reconnects. */
const RECOVER_TIMEOUT = 8_000;
/** Time the displays get to show the pause before the presenter stops sending. */
const PAUSE_DELAY = 300;
/** Time the first new frames get after a pause before the displays show the video again. */
const RESUME_DELAY = 250;

/** The track each sender sends while the presenter is not paused. */
const senderTracks = new WeakMap<RTCRtpSender, MediaStreamTrack>();

/**
 * Starts or stops sending media on a connection. Without a track the sender sends nothing at all,
 * so the display keeps the last picture (instead of the black frames a disabled track sends).
 */
const setSending = (peer: RTCPeerConnection, sending: boolean) =>
    peer.getSenders().forEach((sender) => {
        const track = senderTracks.get(sender);
        if (track) {
            sender
                .replaceTrack(sending ? track : null)
                .catch((e) => console.log('replaceTrack', e));
        }
    });

// All media is relayed through the RoomCast TURN server ('relay'), so a
// connection only works when both peers can reach the server on the network.
const hostSession = async ({
    sid,
    ice,
    send,
    done,
    stream,
    paused,
}: {
    sid: string;
    ice: ICEServer[];
    send: (e: OutgoingMessage) => void;
    done: () => void;
    stream: MediaStream;
    /** A display that joins during a pause gets nothing until the presenter continues. */
    paused: boolean;
}): Promise<RTCPeerConnection> => {
    const peer = new RTCPeerConnection({iceTransportPolicy: 'relay', iceServers: ice});
    peer.onicecandidate = (event) => {
        if (!event.candidate) {
            return;
        }
        send({type: 'hostice', payload: {sid: sid, value: event.candidate}});
    };

    peer.onconnectionstatechange = (event) => {
        console.log('host change', event);
        if (peer.connectionState === 'closed' || peer.connectionState === 'failed') {
            peer.close();
            done();
        }
    };

    stream.getTracks().forEach((track) => senderTracks.set(peer.addTrack(track, stream), track));

    const preferCodec = resolveCodecPlaceholder(loadSettings().preferCodec);
    if (preferCodec) {
        const transceiver = peer
            .getTransceivers()
            .find((t) => t.sender && t.sender.track === stream.getVideoTracks()[0]);

        if (!!transceiver && 'setCodecPreferences' in transceiver) {
            const exactMatch: RTCRtpCodec[] = [];
            const mimeMatch: RTCRtpCodec[] = [];
            const others: RTCRtpCodec[] = [];

            RTCRtpReceiver.getCapabilities('video')?.codecs.forEach((codec) => {
                if (codec.mimeType === preferCodec.mimeType) {
                    if (codec.sdpFmtpLine === preferCodec.sdpFmtpLine) {
                        exactMatch.push(codec);
                    } else {
                        mimeMatch.push(codec);
                    }
                } else {
                    others.push(codec);
                }
            });

            const sortedCodecs = [...exactMatch, ...mimeMatch, ...others];

            console.log('Setting codec preferences', sortedCodecs);
            transceiver.setCodecPreferences(sortedCodecs);
        }
    }

    if (paused) {
        setSending(peer, false);
    }

    const hostOffer = await peer.createOffer({offerToReceiveVideo: true});
    await peer.setLocalDescription(hostOffer);
    send({type: 'hostoffer', payload: {value: hostOffer, sid: sid}});

    return peer;
};

const clientSession = async ({
    sid,
    ice,
    send,
    done,
    onTrack,
    onStuck,
}: {
    sid: string;
    ice: ICEServer[];
    send: (e: OutgoingMessage) => void;
    onTrack: (s: MediaStream) => void;
    done: () => void;
    /** The connection did not (re)connect in time; the caller should start over. */
    onStuck: () => void;
}): Promise<RTCPeerConnection> => {
    const peer = new RTCPeerConnection({iceTransportPolicy: 'relay', iceServers: ice});
    peer.onicecandidate = (event) => {
        if (!event.candidate) {
            return;
        }
        send({type: 'clientice', payload: {sid: sid, value: event.candidate}});
    };
    // Without this the display shows a black tile for as long as the relay does not get through.
    let stuck: number | undefined = window.setTimeout(onStuck, CONNECT_TIMEOUT);
    const clearStuck = () => {
        window.clearTimeout(stuck);
        stuck = undefined;
    };
    peer.onconnectionstatechange = (event) => {
        console.log('client change', event);
        switch (peer.connectionState) {
            case 'connected':
                clearStuck();
                return;
            case 'disconnected':
                // Often transient; only give up when it does not recover.
                clearStuck();
                stuck = window.setTimeout(onStuck, RECOVER_TIMEOUT);
                return;
            case 'failed':
                // Start over instead of silently dropping the presentation from the display.
                clearStuck();
                onStuck();
                peer.close();
                done();
                return;
            case 'closed':
                clearStuck();
                done();
                return;
        }
    };

    let notified = false;
    const stream = new MediaStream();
    peer.ontrack = (event) => {
        stream.addTrack(event.track);
        if (!notified) {
            notified = true;
            onTrack(stream);
        }
    };

    return peer;
};

export const useRoom = (roomId: string, role: Role, options: UseRoomOptions = {}): UseRoom => {
    const {secret} = options;
    const callbacks = React.useRef(options);
    callbacks.current = options;
    const conn = React.useRef<WebSocket | undefined>(undefined);
    const host = React.useRef<Record<string, RTCPeerConnection>>({});
    const client = React.useRef<Record<string, RTCPeerConnection>>({});
    const stream = React.useRef<MediaStream | undefined>(undefined);
    /** True once the server confirmed that we are sharing. */
    const confirmedStreaming = React.useRef(false);
    /** The pause the presenter asked for last; leads over the server state, which lags behind. */
    const paused = React.useRef<PauseMode | ''>('');
    const pauseTimer = React.useRef<number | undefined>(undefined);
    const [state, setState] = React.useState<RoomState>({
        status: 'connecting',
        clientStreams: [],
    });

    const send = React.useCallback((message: OutgoingMessage) => {
        const ws = conn.current;
        if (ws?.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(message));
        }
    }, []);

    const stopLocalStream = React.useCallback(() => {
        window.clearTimeout(pauseTimer.current);
        paused.current = '';
        Object.values(host.current).forEach((peer) => peer.close());
        host.current = {};
        stream.current?.getTracks().forEach((track) => track.stop());
        stream.current = undefined;
    }, []);

    React.useEffect(() => {
        let closed = false;
        let retry: number | undefined;

        const removeClientStream = (sid: string) =>
            setState((current) => ({
                ...current,
                clientStreams: current.clientStreams.filter(({id}) => id !== sid),
            }));

        const connect = () => {
            setState((current) => ({...current, status: 'connecting'}));
            const ws = new WebSocket(urlWithSlash.replace('http', 'ws') + 'stream');
            conn.current = ws;

            ws.onopen = () => {
                ws.send(
                    JSON.stringify({
                        type: 'join',
                        payload: {
                            id: roomId,
                            role,
                            username: loadSettings().name,
                            ...(role === 'share' ? {code: secret} : {key: secret}),
                        },
                    } satisfies OutgoingMessage)
                );
            };

            ws.onmessage = (data) => {
                const event: IncomingMessage = JSON.parse(data.data);
                switch (event.type) {
                    case 'room': {
                        // The server can end our share (e.g. when we hand over our spot).
                        const streaming = !!event.payload.users.find((u) => u.you)?.streaming;
                        if (confirmedStreaming.current && !streaming && stream.current) {
                            stopLocalStream();
                        }
                        confirmedStreaming.current = streaming;
                        setState((current) => ({
                            ...current,
                            status: 'connected',
                            error: undefined,
                            info: event.payload,
                            hostStream: stream.current,
                        }));
                        return;
                    }
                    case 'hostsession':
                        if (!stream.current) {
                            return;
                        }
                        void hostSession({
                            sid: event.payload.id,
                            stream: stream.current,
                            paused: !!paused.current,
                            ice: event.payload.iceServers,
                            send,
                            done: () => delete host.current[event.payload.id],
                        }).then((peer) => {
                            host.current[event.payload.id] = peer;
                            // The presenter may have paused or continued while this was set up.
                            setSending(peer, !paused.current);
                        });
                        return;
                    case 'clientsession': {
                        const {id: sid, peer} = event.payload;
                        void clientSession({
                            sid,
                            send,
                            ice: event.payload.iceServers,
                            done: () => {
                                delete client.current[sid];
                                removeClientStream(sid);
                            },
                            onStuck: () => {
                                // Start over: on rejoin the server opens new sessions for all shares.
                                if (client.current[sid] && conn.current === ws) {
                                    console.log('client session stuck, reconnecting', sid);
                                    ws.close(4000, 'stuck');
                                }
                            },
                            onTrack: (clientStream) =>
                                setState((current) => ({
                                    ...current,
                                    clientStreams: [
                                        ...current.clientStreams,
                                        {id: sid, stream: clientStream, peer_id: peer},
                                    ],
                                })),
                        }).then((p) => (client.current[sid] = p));
                        return;
                    }
                    case 'clientice':
                        void host.current[event.payload.sid]?.addIceCandidate(event.payload.value);
                        return;
                    case 'clientanswer':
                        void host.current[event.payload.sid]?.setRemoteDescription(
                            event.payload.value
                        );
                        return;
                    case 'hostoffer':
                        void (async () => {
                            const peer = client.current[event.payload.sid];
                            if (!peer) {
                                return;
                            }
                            await peer.setRemoteDescription(event.payload.value);
                            const answer = await peer.createAnswer();
                            await peer.setLocalDescription(answer);
                            send({
                                type: 'clientanswer',
                                payload: {sid: event.payload.sid, value: answer},
                            });
                        })();
                        return;
                    case 'hostice':
                        void client.current[event.payload.sid]?.addIceCandidate(
                            event.payload.value
                        );
                        return;
                    case 'notice':
                        if (event.payload.key === 'share-full') {
                            // The server refused our share; release the screen capture.
                            stopLocalStream();
                            setState((current) => ({...current, hostStream: undefined}));
                        }
                        callbacks.current.onNotice?.(event.payload);
                        return;
                    case 'annotation': {
                        const {user, ...op} = event.payload;
                        callbacks.current.onAnnotation?.(user, op);
                        return;
                    }
                    case 'endshare':
                        client.current[event.payload]?.close();
                        host.current[event.payload]?.close();
                        delete client.current[event.payload];
                        delete host.current[event.payload];
                        removeClientStream(event.payload);
                        return;
                }
            };

            ws.onclose = (event) => {
                // Ignore a stale socket that closes after a newer one was opened.
                if (conn.current !== ws) {
                    return;
                }
                conn.current = undefined;
                confirmedStreaming.current = false;
                Object.values(client.current).forEach((peer) => peer.close());
                client.current = {};
                stopLocalStream();
                const denied = event.reason.startsWith(AUTH_PREFIX);
                setState((current) => ({
                    ...current,
                    status: denied ? 'denied' : 'disconnected',
                    error: denied
                        ? event.reason.slice(AUTH_PREFIX.length)
                        : event.reason || undefined,
                    hostStream: undefined,
                    clientStreams: [],
                }));
                if (!closed && !denied) {
                    retry = window.setTimeout(connect, RECONNECT_DELAY);
                }
            };
        };

        connect();
        return () => {
            closed = true;
            window.clearTimeout(retry);
            conn.current?.close(1000, 'leaving');
        };
    }, [roomId, role, secret, send, stopLocalStream]);

    const stopShare = React.useCallback(() => {
        stopLocalStream();
        send({type: 'stopshare', payload: {}});
        setState((current) => ({...current, hostStream: undefined}));
    }, [send, stopLocalStream]);

    const share = React.useCallback(async () => {
        if (typeof navigator.mediaDevices?.getDisplayMedia !== 'function') {
            callbacks.current.onShareError?.('unsupported');
            return;
        }
        try {
            const {framerate, width, height} = loadSettings();
            stream.current = await navigator.mediaDevices.getDisplayMedia({
                video: {
                    frameRate: framerate,
                    ...(width > 0 && {width: {max: width}}),
                    ...(height > 0 && {height: {max: height}}),
                },
                audio: {
                    echoCancellation: false,
                    autoGainControl: false,
                    noiseSuppression: false,
                },
            });
        } catch (e) {
            if ((e as DOMException)?.name !== 'NotAllowedError') {
                callbacks.current.onShareError?.(String(e));
            }
            return;
        }

        stream.current.getVideoTracks()[0]?.addEventListener('ended', () => stopShare());
        setState((current) => ({...current, hostStream: stream.current}));
        send({type: 'share', payload: {}});
    }, [send, stopShare]);

    const setName = React.useCallback(
        (name: string) => send({type: 'name', payload: {username: name}}),
        [send]
    );

    const pause = React.useCallback(
        (mode: PauseMode | '') => {
            if (!stream.current) {
                return;
            }
            // A quick freeze → continue (or the other way round) must not let an older step win.
            window.clearTimeout(pauseTimer.current);
            paused.current = mode;
            const peers = () => Object.values(host.current);
            if (mode) {
                // Tell the displays first (a frozen display keeps the last picture), then stop sending.
                send({type: 'pause', payload: {mode}});
                pauseTimer.current = window.setTimeout(
                    () => peers().forEach((peer) => setSending(peer, false)),
                    PAUSE_DELAY
                );
            } else {
                peers().forEach((peer) => setSending(peer, true));
                // Give the first new frames a moment before the displays show them again.
                pauseTimer.current = window.setTimeout(
                    () => send({type: 'pause', payload: {mode: ''}}),
                    RESUME_DELAY
                );
            }
        },
        [send]
    );

    return {state, share, stopShare, setName, send, pause};
};
