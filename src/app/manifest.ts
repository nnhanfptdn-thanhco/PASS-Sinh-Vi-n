import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Chợ Pass Sinh Viên",
    short_name: "Chợ Pass SV",
    description:
      "Nền tảng mua bán và pass đồ cũ dành riêng cho sinh viên Việt Nam đã xác thực thẻ.",
    start_url: "/",
    display: "standalone",
    background_color: "#f8fafc",
    theme_color: "#059669",
    lang: "vi",
    icons: [
      {
        src: "/apple-touch-icon.png",
        sizes: "180x180",
        type: "image/png",
        purpose: "any",
      },
    ],
  };
}
