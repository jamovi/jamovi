'use strict';

export type FrameCommsHandlers = { [msgType: string]: (...args: any[]) => any };

/**
 * Calls functions in another window, and answers its calls. Each end is given
 * the other's window, the same name, and the functions the other can call.
 */
export class FrameComms {

    private _pending: Map<number, { resolve: (value: any) => void, reject: (reason: any) => void }> = new Map();
    private _nextId = 1;

    constructor(private _other: Window, private _name: string, private _handlers: FrameCommsHandlers) {
        window.addEventListener('message', this._onMessage);
    }

    send(msgType: string, ...args: any[]): Promise<any> {
        const fRequestID = this._nextId++;
        return new Promise((resolve, reject) => {
            this._pending.set(fRequestID, { resolve, reject });
            this._post({ fRequestID, msgType, args });
        });
    }

    disconnect() {
        window.removeEventListener('message', this._onMessage);
        this._pending.clear();
    }

    private _post(message: object) {
        this._other.postMessage({ namespace: this._name, ...message }, '*');
    }

    private _onMessage = (event: MessageEvent) => {
        if (event.source !== this._other || event.data?.namespace !== this._name)
            return;

        const { fRequestID, fResponseID, msgType, args, success, result, error } = event.data;

        if (fRequestID) {
            if ( ! Object.hasOwn(this._handlers, msgType))
                return;
            const value = this._handlers[msgType](...args);
            if (typeof value?.then === 'function') {
                value.then(
                    (result: any) => this._post({ fResponseID: fRequestID, success: true, result }),
                    (error: any) => this._post({ fResponseID: fRequestID, success: false, error }));
            }
            else {
                this._post({ fResponseID: fRequestID, success: true, result: value });
            }
        }
        else if (fResponseID) {
            const pending = this._pending.get(fResponseID);
            if (pending === undefined)
                return;
            this._pending.delete(fResponseID);
            if (success)
                pending.resolve(result);
            else
                pending.reject(error);
        }
    };
}

export default FrameComms;
