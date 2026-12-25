import Modes from '@config/modes';
import {logger, LogTypes} from '@lib/logger';
import MTPNetworker from '@lib/mtproto/networker';
import Obfuscation, {Obfuscator} from '@lib/mtproto/transports/obfuscation';
import MTTransport, {MTConnection, MTConnectionConstructable} from '@lib/mtproto/transports/transport';
// import intermediatePacketCodec from '@lib/mtproto/transports/intermediate';
import abridgedPacketCodec from '@lib/mtproto/transports/abridged';
// import paddedIntermediatePacketCodec from '@lib/mtproto/transports/padded';
import {ConnectionStatus} from '@lib/mtproto/connectionStatus';
import transportController from '@lib/mtproto/transports/controller';
import bytesToHex from '@helpers/bytes/bytesToHex';
// import networkStats from '@lib/mtproto/networkStats';
import ctx from '@environment/ctx';

export default class TcpObfuscated implements MTTransport {
  protected codec = abridgedPacketCodec;
  private _obfuscation: Obfuscator;

  public networker: MTPNetworker;

  private pending: Array<Partial<{
    resolve: any,
    reject: any,
    body: Uint8Array,
    encoded?: Uint8Array,
    bodySent: boolean
  }>> = [];

  private debug = Modes.debug && false/* true */;
  private log: ReturnType<typeof logger>;
  public connected = false;
  private lastCloseTime: number;
  public connection: MTConnection;

  private autoReconnect = true;
  private reconnectTimeout: number;
  private releasingPending: object;
  private retryReleaseTimer: number;
  private __dgUploadReopened?: boolean;

  // private debugPayloads: MTPNetworker['debugRequests'] = [];

  protected get obfuscation(): Obfuscator {
    return this._obfuscation ??= this.createObfuscation();
  }

  protected createObfuscation(): Obfuscator {
    return new Obfuscation();
  }

  constructor(
    private Connection: MTConnectionConstructable,
    private dcId: number,
    private url: string,
    private logSuffix: string,
    private retryTimeout: number
  ) {
    let logTypes = LogTypes.Error | LogTypes.Log;
    if(this.debug) logTypes |= LogTypes.Debug;
    this.log = logger(`TCP-${dcId}` + logSuffix, logTypes);
    this.log('constructor');

    this.connect();
  }

  private onOpen = async() => {
    const __dgConn = this.connection;

    if(import.meta.env.VITE_MTPROTO_AUTO && Modes.multipleTransports) {
      transportController.setTransportOpened('websocket');
    }

    let initPayload: Uint8Array;
    try {
      initPayload = await this.obfuscation.init(this.codec);
    } catch(e) {
      this.log.error('obfuscation init error:', e);
      if(this.connected) {
        this.close();
      }
      return;
    }

    if(__dgConn !== this.connection) {
      return;
    }

    this.connected = true;

    try {
      this.connection.send(initPayload);
    } catch(e) {
      this.log.error('send init error:', e);
      this.close();
      return;
    }

    if(this.networker) {
      if(this.networker.isFileUpload && !this.__dgUploadReopened) {
        this.__dgUploadReopened = true;
        this.networker.onTransportOpen(true);
      } else {
        this.pending.length = 0; // ! clear queue and reformat messages to container, because if sending simultaneously 10+ messages, connection will die
        this.networker.onTransportOpen();
      }
    }
    /*  else {
      for(const pending of this.pending) {
        if(pending.encoded && pending.body) {
          pending.encoded = this.encodeBody(pending.body);
        }
      }
    } */

    setTimeout(() => {
      this.releasePending();
    }, 0);
  };

  private onMessage = async(buffer: ArrayBuffer) => {
    // networkStats.addReceived(this.dcId, buffer.byteLength);

    const time = Date.now();
    let data = await this.obfuscation.decode(new Uint8Array(buffer));
    data = this.codec.readPacket(data);

    if(this.networker) { // authenticated!
      // this.pending = this.pending.filter((p) => p.body); // clear pending

      this.networker.onTransportData(data, time);

      // this.dd();
      return;
    }

    // console.log('got hex:', data.hex);
    const pending = this.pending.shift();
    if(!pending) {
      this.debug && this.log.debug('no pending for res:', bytesToHex(data));
      return;
    }

    pending.resolve(data);
  };

  private onClose = () => {
    this.clear();

    let needTimeout: number, retryAt: number;
    if(this.autoReconnect) {
      const time = Date.now();
      const diff = time - this.lastCloseTime;
      needTimeout = !isNaN(diff) && diff < this.retryTimeout ? this.retryTimeout - diff : 0;
      retryAt = time + needTimeout;
    }

    if(this.networker) {
      this.networker.setConnectionStatus(ConnectionStatus.Closed, retryAt);
      this.pending.length = 0;
    }

    if(this.autoReconnect) {
      this.log('will try to reconnect after timeout:', needTimeout / 1000);
      this.reconnectTimeout = ctx.setTimeout(this.reconnect, needTimeout);
    } else {
      this.log('reconnect isn\'t needed');
    }
  };

  public clear() {
    this.releasingPending = undefined;
    if(this.retryReleaseTimer) {
      clearTimeout(this.retryReleaseTimer);
      this.retryReleaseTimer = undefined;
    }

    if(import.meta.env.VITE_MTPROTO_AUTO && Modes.multipleTransports) {
      if(this.connected) {
        transportController.setTransportClosed('websocket');
      }
    }

    this.connected = false;

    if(this.connection) {
      this.connection.removeEventListener('open', this.onOpen);
      this.connection.removeEventListener('close', this.onClose);
      this.connection.removeEventListener('message', this.onMessage);
      this.connection = undefined;
    }
  }

  /**
   * invoke only when closed
   */
  public reconnect = () => {
    if(this.reconnectTimeout !== undefined) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = undefined;
    }

    if(this.connection) {
      return;
    }

    this.log('trying to reconnect...');
    this.lastCloseTime = Date.now();

    if(!this.networker) {
      for(const pending of this.pending) {
        if(pending.bodySent) {
          pending.bodySent = false;
        }
      }
    } else {
      this.networker.setConnectionStatus(ConnectionStatus.Connecting);
    }

    this.connect();
  }

  public forceReconnect() {
    this.close();
    this.reconnect();
  }

  public destroy() {
    this.setAutoReconnect(false);
    this.close();

    if(this.obfuscation) {
      this.obfuscation.destroy();
    }

    this.pending.forEach((pending) => {
      if(pending.reject) {
        pending.reject();
      }
    });
    this.pending.length = 0;
  }

  public close() {
    const connection = this.connection;
    if(connection) {
      const connected = this.connected;
      this.clear();
      if(connected) { // wait for buffered messages if they are there
        connection.addEventListener('message', this.onMessage);
        connection.addEventListener('close', () => {
          connection.removeEventListener('message', this.onMessage);
        }, {once: true});
        connection.close();
      }
    }
  }

  /**
   * Will connect if enable and disconnected \
   * Will reset reconnection timeout if disable
   */
  public setAutoReconnect(enable: boolean) {
    this.autoReconnect = enable;

    if(!enable) {
      if(this.reconnectTimeout !== undefined) {
        clearTimeout(this.reconnectTimeout);
        this.reconnectTimeout = undefined;
      }
    } else if(!this.connection && this.reconnectTimeout === undefined) {
      this.reconnect();
    }
  }

  private connect() {
    if(this.connection) {
      this.close();
    }

    this.connection = new this.Connection(this.dcId, this.url, this.logSuffix);
    this.connection.addEventListener('open', this.onOpen);
    this.connection.addEventListener('close', this.onClose);
    this.connection.addEventListener('message', this.onMessage);
  }

  public changeUrl(url: string) {
    if(this.url === url) {
      return;
    }

    this.url = url;
    this.forceReconnect();
  }

  private encodeBody(body: Uint8Array) {
    const toEncode = this.codec.encodePacket(body);

    // this.log('send before obf:', /* body.hex, nonce.hex, */ toEncode.hex);
    const encoded = this.obfuscation.encode(toEncode);
    // this.log('send after obf:', enc.hex);

    return encoded;
  }

  public send(body: Uint8Array) {
    this.debug && this.log.debug('-> body length to pending:', body.length);

    const encoded: typeof body = /* this.connected ? this.encodeBody(body) :  */undefined;

    // return;

    if(this.networker) {
      this.pending.push({body, encoded});
      this.releasePending();
    } else {
      const promise = new Promise<typeof body>((resolve, reject) => {
        this.pending.push({resolve, reject, body, encoded});
      });

      this.releasePending();

      return promise;
    }
  }

  private async releasePending() {
    if(!this.connected || this.releasingPending) {
      return;
    }

    const token = {};
    this.releasingPending = token;
    const conn = this.connection;

    let length = this.pending.length;
    let sent = false;
    let failed = false;

    try {
      for(let i = 0; i < length; ++i) {
        const pending = this.pending[i];
        if(!pending) {
          break;
        }

        const {body, bodySent} = pending;
        if(body && !bodySent) {
          this.debug && this.log.debug('-> body length to send:', body.length);

          let encoded = pending.encoded;
          if(!encoded) {
            try {
              encoded = pending.encoded = await this.encodeBody(body);
            } catch(err) {
              failed = true;
              this.log.error('encodeBody error:', err);
              break;
            }
          }

          if(!this.connected || this.connection !== conn) {
            break;
          }

          try {
            this.connection.send(encoded);
          } catch(err) {
            failed = true;
            this.log.error('connection.send error:', err);
            break;
          }

          if(!pending.resolve) { // remove if no response needed
            this.pending.splice(i--, 1);
            length--;
          } else {
            pending.bodySent = true;
          }

          sent = true;
        }
      }
    } catch(err) {
      failed = true;
      this.log.error('releasePending error:', err);
    } finally {
      if(this.releasingPending === token) {
        this.releasingPending = undefined;
      }

      if(this.connected && this.connection === conn && this.pending.length) {
        if(sent && !failed) {
          this.releasePending();
        } else if(failed && !this.retryReleaseTimer) {
          this.retryReleaseTimer = ctx.setTimeout(() => {
            this.retryReleaseTimer = undefined;
            if(this.connected && this.pending.length) {
              this.releasePending();
            }
          }, 1000);
        }
      }
    }
  }
}
