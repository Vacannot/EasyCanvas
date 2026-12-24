import {double} from "./helper.js";
onmessage = async ({data}) => {
  const bytes = new Uint8Array(await data.blob.arrayBuffer());
  postMessage({doubled: double(data.n), size: bytes.length, blob: new Blob([bytes])});
};
