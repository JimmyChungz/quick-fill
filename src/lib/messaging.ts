import type { Message } from './types';

let generation = '0';
let revision = 0;
export function setGeneration(value: string): void {
  generation = value;
  revision++;
}
export function currentGeneration(): string {
  return generation;
}

export function send(msg: Message): Promise<unknown> {
  const started = revision;
  const requestedGeneration = msg.generation ?? generation;
  const profileWrite = msg.type === 'qf.update_profile' || msg.type === 'qf.delete_profile' || msg.type === 'qf.import';
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(
        { ...msg, generation: requestedGeneration },
        (response) => {
          const err = chrome.runtime.lastError;
          if (err) reject(new Error(err.message ?? 'sendMessage failed'));
          else if (!response || typeof response !== 'object')
            reject(new Error('后台未返回有效响应，请重试'));
          else if (response.type === 'qf.error')
            reject(new Error(response.message || '操作失败'));
          else if (profileWrite && (response.type !== 'qf.profiles' || !Array.isArray(response.profiles) ||
                   response.generation !== requestedGeneration || started !== revision))
            reject(new Error('无法确认写入结果，请刷新后核对记录'));
          else {
            if (started === revision && typeof response.generation === 'string')
              generation = response.generation;
            resolve(response);
          }
        },
      );
    } catch (e) {
      reject(e);
    }
  });
}
