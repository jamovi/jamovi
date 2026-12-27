
'use strict';

import ProtoBuf from 'protobufjs';

import auth from './auth/auth';
import ProgressStream from './utils/progressstream';

import PROTO_DEFN from '../assets/coms.proto?raw';

interface ComsTransaction {
    id : number,
    resolve : (data: any) => void,
    reject  : (reason?: string) => void,
    onprogress : (progress: [number, number]) => void,
    requestTime : Date
}

const RETRY_INTERVALS = [0, 200, 400, 600, 800];
const CONNECT_TIMEOUT = 5000;

class Coms {

    _transId: number = 0;
    _ws: WebSocket;
    _opened: boolean;
    Messages: any;
    ready: Promise<void>;
    _listeners: { eventName:string, callback: (...args: any[]) => void }[] = [];
    _transactions: ComsTransaction[] = [];
    _lastReceived: number = 0;
    _verifying: WebSocket | null = null;  // the socket being verified
    _createCheck: (() => any) | null = null;

    constructor() {

        const builder = ProtoBuf.loadProto(PROTO_DEFN);
        this.Messages = builder.build().jamovi.coms;

        this.ready = Promise.resolve();
    }

    // provides the request used to check that what we were connected to is
    // still there. an error in response means that it isn't. the function can
    // return null if there's nothing to check
    setCheck(createCheck: () => any) {
        this._createCheck = createCheck;
    }

    // a timeout of zero leaves it to the browser to give up
    connect(timeout: number = 0): Promise<void> {

        let url = `${ window.location.origin }${ window.location.pathname }coms`;
        url = url.replace('http', 'ws'); // http -> ws, https -> wss

        return new Promise((resolve, reject) => {

            this._ws = new WebSocket(url);
            this._ws.binaryType = 'arraybuffer';
            this._opened = false;

            let timer: ReturnType<typeof setTimeout> | undefined;
            if (timeout > 0) {
                timer = setTimeout(() => {
                    this._discard();
                    reject('WebSocket timed out connecting');
                }, timeout);
            }

            this._ws.onopen = () => {
                clearTimeout(timer);
                this._opened = true;
                resolve();
            };

            this._ws.onmessage = (event) => {
                this.receive(event);
            };

            this._ws.onerror = (err) => {
                clearTimeout(timer);
                if ( ! this._opened)
                    reject('WebSocket failed to connect');
            };

            this._ws.onclose = (event) => {

                if ( ! this._opened)
                    return;

                this._opened = false;

                if ([1000, 1001].includes(event.code))
                    // person is navigating away
                    // but just in case they aren't
                    this.reconnect([2000])
                else
                    this.reconnect([...RETRY_INTERVALS])
            };
        });
    }

    // whether the websocket to the session is up. it's down while a dropped
    // connection is being retried, and for good once the retries run out
    get connected(): boolean {
        return this._opened === true;
    }

    // checks the connection is still alive, and that what we were connected to
    // is still there. a socket can look open long after the connection has
    // gone: an iPad suspends a page in the background, and on resuming, the
    // socket may never report its close. if nothing at all arrives in response
    // (any message counts, as the reply can be queued behind a long request,
    // an open, say) the socket is given up on, and reconnected as for a
    // dropped connection
    verify(retries: number[] = [...RETRY_INTERVALS], timeout: number = 5000) {

        const ws = this._ws;

        if ( ! this._opened || this._verifying === ws)
            return;

        // already closed, but not yet reported; no need to wait
        if (ws.readyState !== WebSocket.OPEN) {
            this._abandon(retries);
            return;
        }

        const request = this._createCheck?.();
        if ( ! request)
            return;

        this._verifying = ws;
        const sentAt = Date.now();

        this.send(request).catch(() => {
            // the server is there, but it's not the one we were connected to
            // (it's been restarted), or it's since ended our instance
            if (this._ws === ws && this._opened)
                this._fail();
        });

        setTimeout(() => {
            if (this._verifying === ws)
                this._verifying = null;
            if (this._ws !== ws || ! this._opened)
                return;
            if (this._lastReceived >= sentAt)
                return;
            this._abandon(retries);
        }, timeout);
    }

    // closes the current socket, without waiting for it to report its close
    _discard() {
        const ws = this._ws;
        ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
        ws.close();
        this._opened = false;
    }

    // gives up on the current socket and reconnects
    _abandon(retries: number[]) {
        this._discard();
        this.reconnect(retries);
    }

    // gives up on the current socket for good
    _fail() {
        this._discard();
        this._notifyEvent('failure');
    }

    reconnect(retries: number[]) {
        if (retries.length === 0) {
            this._notifyEvent('failure');
            return;
        }

        const retryIn = retries.shift();
        setTimeout(() => {
            this.connect(CONNECT_TIMEOUT).then(() => {
                // connecting isn't enough, a server which has been restarted
                // accepts connections for instances it doesn't have. a server
                // which doesn't answer uses up a retry
                this.verify(retries);
            }, () => {
                this.reconnect(retries);
            });
        }, retryIn);
    }

    send(request): ProgressStream<[number, number], any> {

        const { stream, progress, resolve, reject } = ProgressStream.withResolvers<[number, number], any>();

        this._transId++;

        request.id = this._transId;
        try {
            this._ws.send(request.toArrayBuffer());
        }
        catch (e) {
            reject(e);
            return stream;
        }

        this._transactions.push({
            id : this._transId,
            resolve : resolve,
            reject  : reject,
            onprogress : progress,
            requestTime : new Date()
        });

        return stream;
    }

    sendP(request) {
        this._transId++;
        request.id = this._transId;
        this._ws.send(request.toArrayBuffer());
    }

    receive(event) {

        this._lastReceived = Date.now();

        let response = this.Messages.ComsMessage.decode(event.data);

        if (response.id === 0) {
            this._notifyEvent('broadcast', response);
            return;
        }

        let found = false;

        for (let i = 0; i < this._transactions.length; i++) {

            let trans = this._transactions[i];
            if (trans.id === response.id) {
                found = true;
                if (response.status === this.Messages.Status.COMPLETE) {
                    this._transactions.splice(i, 1);
                    trans.resolve(response);
                }
                else if (response.status === this.Messages.Status.ERROR) {
                    this._transactions.splice(i, 1);
                    trans.reject(response.error);
                }
                else if (response.status === this.Messages.Status.IN_PROGRESS)
                    trans.onprogress([ response.progress, response.progressTotal ]);
                else
                    console.log("Shouldn't get here!");
                break;
            }
        }

        if ( ! found)
            this._notifyEvent('broadcast', response);
    }

    on(eventName: string, callback: (...args: any[]) => void) {
        this._listeners.push({ eventName, callback });
    }

    off(eventName: string, callback: (...args: any[]) => void) {
        this._listeners = this._listeners.filter(v => v.eventName !== eventName || v.callback !== callback);
    }

    _notifyEvent(eventName: string, event?: any) {
        for (let listener of this._listeners) {
            if (listener.eventName === eventName)
                listener.callback(event);
        }
    }

    async post(url, init) {
        let headers = init.headers || { };
        let token = await auth.getAuthToken();
        if (token)
            headers.Authorization = `Bearer ${ token }`;
        init.headers = headers;
        init.method = 'POST';
        let response = await fetch(url, init);
        if ( ! response.ok)
            throw Error(`HTTP error code ${ response.status }`);
        return response;
    }

}

export default Coms;
