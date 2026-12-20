// /share と /share/* を非公開Worker `atomiru` へそのまま渡す。
import { forwardToWorker } from '../../lib/forward.js';

export const onRequest = forwardToWorker;
