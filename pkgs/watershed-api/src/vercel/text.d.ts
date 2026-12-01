// CSV files are inlined as text by esbuild (scripts/build.mjs, loader "text").
declare module "*.csv" {
  const text: string;
  export default text;
}
