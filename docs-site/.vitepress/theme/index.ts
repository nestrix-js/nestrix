import "@fontsource-variable/instrument-sans/wght.css";
import DefaultTheme from "vitepress/theme-without-fonts";
import { h } from "vue";

import dark from "../../../docs/images/overview-dark.webp";
import light from "../../../docs/images/overview-light.webp";
import "./style.css";

const picture = (src: string, only: string) =>
  h("img", {
    src,
    class: only,
    loading: "lazy",
    width: 1920,
    height: 1200,
    alt: "The Overview: a failing route, a repeated query and a slow route, then where the time goes",
  });

export default {
  extends: DefaultTheme,
  Layout: () =>
    h(DefaultTheme.Layout, null, {
      "home-hero-after": () =>
        h("div", { class: "home-picture" }, [
          picture(light, "light-only"),
          picture(dark, "dark-only"),
        ]),
    }),
};
