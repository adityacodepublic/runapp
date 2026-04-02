declare module "png-to-ico" {
  export default function pngToIco(
    input: string | string[] | Buffer | Buffer[],
    options?: { interpolation?: string },
  ): Promise<Buffer>;
}
