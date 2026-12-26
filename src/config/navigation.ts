import { platformIcons } from "@/assets/platform-icons";
import type { SolarIcon } from "@/components/ui/solar-icons";
import { FileTerminalIcon, ChartBarIcon as ChartBar, CloudUploadIcon as CloudUpload, FineTuneIcon as FineTune, ListIcon as List, TerminalIcon as Terminal, UserSearchIcon } from "@/components/ui/solar-icons";

export type PlatformId =
  | "wechat-drama"
  | "wechat-miniprogram-drama"
  | "meituan-drama"
  | "taobao-drama"
  | "kuaishou-drama"
  | "weibo-drama"
  | "qq-drama"
  | "tencent-huolong-drama"
  | "iqiyi-drama"
  | "baidu-drama"
  | "douyin-drama"
  | "tiktok-drama"
  | "pinduoduo-drama"
  | "youtube-drama";

export type SharedPlatformRoute = `${PlatformId}/${"collection" | "logs"}`;

export type AppRoute =
  | "tools/dagouxiong"
  | "tools/jianying"
  | "tools/video-separation"
  | SharedPlatformRoute
  | "app/updates"
  | "app/mcp"
  | "app/config"
  | "wechat-drama/data-sync"
  | "wechat-drama/publish"
  | "wechat-drama/config"
  | "wechat-drama/accounts"
  | "wechat-drama/service"
  | "wechat-miniprogram-drama/service"
  | "wechat-miniprogram-drama/config"
  | "wechat-miniprogram-drama/baidu-upload"
  | "wechat-miniprogram-drama/catalog-upload"
  | "meituan-drama/service"
  | "meituan-drama/config"
  | "taobao-drama/service"
  | "taobao-drama/config"
  | "kuaishou-drama/service"
  | "wechat-drama/recreation"
  | "kuaishou-drama/recreation"
  | "kuaishou-drama/account-sync"
  | "kuaishou-drama/config"
  | "kuaishou-drama/projects"
  | "kuaishou-drama/schedule"
  | "kuaishou-drama/analytics"
  | "kuaishou-drama/settings"
  | "weibo-drama/service"
  | "weibo-drama/config"
  | "qq-drama/service"
  | "qq-drama/config"
  | "tencent-huolong-drama/service"
  | "tencent-huolong-drama/repair"
  | "tencent-huolong-drama/config"
  | "iqiyi-drama/service"
  | "iqiyi-drama/config"
  | "baidu-drama/service"
  | "baidu-drama/config"
  | "douyin-drama/service"
  | "douyin-drama/config"
  | "tiktok-drama/service"
  | "tiktok-drama/netdisk"
  | "tiktok-drama/config"
  | "pinduoduo-drama/service"
  | "pinduoduo-drama/records"
  | "pinduoduo-drama/config"
  | "pinduoduo-drama/script-ai"
  | "pinduoduo-drama/repair"
  | "youtube-drama/service"
  | "youtube-drama/config"
  | "youtube-drama/create"
  | "youtube-drama/accounts";

const appRoutes = [
  "tools/dagouxiong",
  "tools/jianying",
  "youtube-drama/create",
  "youtube-drama/accounts",
  "youtube-drama/service",
  "youtube-drama/config",
  "youtube-drama/logs",
  "tools/video-separation",
  "app/updates",
  "app/mcp",
  "app/config",
  "wechat-drama/data-sync",
  "wechat-drama/publish",
  "wechat-drama/config",
  "wechat-drama/logs",
  "wechat-drama/accounts",
  "wechat-drama/service",
  "wechat-miniprogram-drama/service",
  "wechat-miniprogram-drama/config",
  "wechat-miniprogram-drama/baidu-upload",
  "wechat-miniprogram-drama/catalog-upload",
  "wechat-miniprogram-drama/logs",
  "meituan-drama/service",
  "meituan-drama/config",
  "meituan-drama/logs",
  "taobao-drama/service",
  "taobao-drama/config",
  "taobao-drama/logs",
  "kuaishou-drama/service",
  "wechat-drama/recreation",
  "kuaishou-drama/recreation",
  "kuaishou-drama/account-sync",
  "kuaishou-drama/config",
  "kuaishou-drama/logs",
  "kuaishou-drama/projects",
  "kuaishou-drama/schedule",
  "kuaishou-drama/analytics",
  "kuaishou-drama/settings",
  "weibo-drama/service",
  "weibo-drama/config",
  "weibo-drama/logs",
  "qq-drama/service",
  "qq-drama/config",
  "qq-drama/logs",
  "tencent-huolong-drama/service",
  "tencent-huolong-drama/repair",
  "tencent-huolong-drama/config",
  "tencent-huolong-drama/logs",
  "iqiyi-drama/service",
  "iqiyi-drama/config",
  "iqiyi-drama/logs",
  "baidu-drama/service",
  "baidu-drama/config",
  "baidu-drama/logs",
  "douyin-drama/service",
  "douyin-drama/config",
  "douyin-drama/logs",
  "tiktok-drama/service",
  "tiktok-drama/netdisk",
  "tiktok-drama/config",
  "tiktok-drama/logs",
  "pinduoduo-drama/service",
  "pinduoduo-drama/records",
  "pinduoduo-drama/config",
  "pinduoduo-drama/script-ai",
  "pinduoduo-drama/repair",
  "pinduoduo-drama/logs",
] as const satisfies readonly AppRoute[];

export type NavigationItem = {
  title: string;
  route: AppRoute;
  icon: SolarIcon;
};

export type NavigationGroup = {
  title: string;
  items: NavigationItem[];
};

export type PlatformNavigationItem = {
  id: PlatformId;
  title: string;
  routePrefix: string;
  serviceRoute: AppRoute;
  configRoute: AppRoute;
  logoSrc: string;
};

export const defaultRoute: AppRoute = "wechat-drama/service";
export const globalConfigRoute: AppRoute = "app/config";

export const toolNavigation = [
  { title: "剪映", route: "tools/jianying" },
  { title: "视频处理", route: "tools/video-separation" },
  { title: "大狗熊", route: "tools/dagouxiong" },
] as const satisfies ReadonlyArray<{ title: string; route: AppRoute }>;

export function routePath(route: AppRoute) {
  return `/${route}`;
}

export function returnRouteFromLocationState(state: unknown): AppRoute {
  if (!state || typeof state !== "object" || !("returnRoute" in state)) {
    return defaultRoute;
  }

  const returnRoute = (state as { returnRoute?: unknown }).returnRoute;
  return typeof returnRoute === "string" &&
    !returnRoute.startsWith("app/") &&
    isAppRoute(returnRoute)
    ? returnRoute
    : defaultRoute;
}

export function platformContextRoute(route: AppRoute, state: unknown): AppRoute {
  return route.startsWith("app/") ? returnRouteFromLocationState(state) : route;
}

export const platformNavigation: PlatformNavigationItem[] = [
  {
    id: "wechat-drama",
    title: "微信视频号",
    routePrefix: "wechat-drama",
    serviceRoute: "wechat-drama/service",
    configRoute: "wechat-drama/config",
    logoSrc: platformIcons["wechat-drama"],
  },
  {
    id: "wechat-miniprogram-drama",
    title: "微信小程序",
    routePrefix: "wechat-miniprogram-drama",
    serviceRoute: "wechat-miniprogram-drama/service",
    configRoute: "wechat-miniprogram-drama/config",
    logoSrc: platformIcons["wechat-miniprogram-drama"],
  },
  {
    id: "meituan-drama",
    title: "美团",
    routePrefix: "meituan-drama",
    serviceRoute: "meituan-drama/service",
    configRoute: "meituan-drama/config",
    logoSrc: platformIcons["meituan-drama"],
  },
  {
    id: "taobao-drama",
    title: "淘宝",
    routePrefix: "taobao-drama",
    serviceRoute: "taobao-drama/service",
    configRoute: "taobao-drama/config",
    logoSrc: platformIcons["taobao-drama"],
  },
  {
    id: "kuaishou-drama",
    title: "快手",
    routePrefix: "kuaishou-drama",
    serviceRoute: "kuaishou-drama/service",
    configRoute: "kuaishou-drama/config",
    logoSrc: platformIcons["kuaishou-drama"],
  },
  {
    id: "qq-drama",
    title: "QQ",
    routePrefix: "qq-drama",
    serviceRoute: "qq-drama/service",
    configRoute: "qq-drama/config",
    logoSrc: platformIcons["qq-drama"],
  },
  {
    id: "weibo-drama",
    title: "微博",
    routePrefix: "weibo-drama",
    serviceRoute: "weibo-drama/service",
    configRoute: "weibo-drama/config",
    logoSrc: platformIcons["weibo-drama"],
  },
  {
    id: "tencent-huolong-drama",
    title: "火龙漫剧",
    routePrefix: "tencent-huolong-drama",
    serviceRoute: "tencent-huolong-drama/service",
    configRoute: "tencent-huolong-drama/config",
    logoSrc: platformIcons["tencent-huolong-drama"],
  },
  {
    id: "iqiyi-drama",
    title: "爱奇艺",
    routePrefix: "iqiyi-drama",
    serviceRoute: "iqiyi-drama/service",
    configRoute: "iqiyi-drama/config",
    logoSrc: platformIcons["iqiyi-drama"],
  },
  {
    id: "baidu-drama",
    title: "百度",
    routePrefix: "baidu-drama",
    serviceRoute: "baidu-drama/service",
    configRoute: "baidu-drama/config",
    logoSrc: platformIcons["baidu-drama"],
  },
  {
    id: "douyin-drama",
    title: "抖音",
    routePrefix: "douyin-drama",
    serviceRoute: "douyin-drama/service",
    configRoute: "douyin-drama/config",
    logoSrc: platformIcons["douyin-drama"],
  },
  {
    id: "tiktok-drama",
    title: "TikTok",
    routePrefix: "tiktok-drama",
    serviceRoute: "tiktok-drama/service",
    configRoute: "tiktok-drama/config",
    logoSrc: platformIcons["tiktok-drama"],
  },
  {
    id: "pinduoduo-drama",
    title: "拼多多",
    routePrefix: "pinduoduo-drama",
    serviceRoute: "pinduoduo-drama/service",
    configRoute: "pinduoduo-drama/config",
    logoSrc: platformIcons["pinduoduo-drama"],
  },
  {
    id: "youtube-drama",
    title: "YouTube",
    routePrefix: "youtube-drama",
    serviceRoute: "youtube-drama/service",
    configRoute: "youtube-drama/config",
    logoSrc: platformIcons["youtube-drama"],
  },
];

const platformNavigationGroups: NavigationGroup[] = [
  {
    title: "微信视频号",
    items: [
      {
        title: "传剧",
        route: "wechat-drama/service",
        icon: Terminal,
      },
      { title: "数据同步", route: "wechat-drama/data-sync", icon: ChartBar },
      { title: "二创", route: "wechat-drama/recreation", icon: CloudUpload },
      {
        title: "配置管理",
        route: "wechat-drama/config",
        icon: FineTune,
      },
    ],
  },
  {
    title: "微信小程序",
    items: [
      {
        title: "传剧",
        route: "wechat-miniprogram-drama/service",
        icon: Terminal,
      },
      {
        title: "视频集合上传",
        route: "wechat-miniprogram-drama/baidu-upload",
        icon: CloudUpload,
      },
      {
        title: "素材入库",
        route: "wechat-miniprogram-drama/catalog-upload",
        icon: List,
      },
      {
        title: "配置管理",
        route: "wechat-miniprogram-drama/config",
        icon: FineTune,
      },
    ],
  },
  {
    title: "美团",
    items: [
      {
        title: "传剧",
        route: "meituan-drama/service",
        icon: Terminal,
      },
      {
        title: "配置管理",
        route: "meituan-drama/config",
        icon: FineTune,
      },
    ],
  },
  {
    title: "淘宝",
    items: [
      {
        title: "传剧",
        route: "taobao-drama/service",
        icon: Terminal,
      },
      {
        title: "配置管理",
        route: "taobao-drama/config",
        icon: FineTune,
      },
    ],
  },
  {
    title: "快手",
    items: [
      {
        title: "传剧",
        route: "kuaishou-drama/service",
        icon: Terminal,
      },
      {
        title: "二创",
        route: "kuaishou-drama/recreation",
        icon: CloudUpload,
      },
      { title: "同步账号", route: "kuaishou-drama/account-sync", icon: CloudUpload },
      {
        title: "配置管理",
        route: "kuaishou-drama/config",
        icon: FineTune,
      },
    ],
  },
  {
    title: "QQ",
    items: [
      {
        title: "传剧",
        route: "qq-drama/service",
        icon: Terminal,
      },
      {
        title: "配置管理",
        route: "qq-drama/config",
        icon: FineTune,
      },
    ],
  },
  {
    title: "微博",
    items: [
      {
        title: "传剧",
        route: "weibo-drama/service",
        icon: Terminal,
      },
      {
        title: "配置管理",
        route: "weibo-drama/config",
        icon: FineTune,
      },
    ],
  },
  {
    title: "火龙漫剧",
    items: [
      {
        title: "传剧",
        route: "tencent-huolong-drama/service",
        icon: Terminal,
      },
      { title: "改剧", route: "tencent-huolong-drama/repair", icon: List },
      {
        title: "配置管理",
        route: "tencent-huolong-drama/config",
        icon: FineTune,
      },
    ],
  },
  {
    title: "爱奇艺",
    items: [
      {
        title: "传剧",
        route: "iqiyi-drama/service",
        icon: Terminal,
      },
      {
        title: "配置管理",
        route: "iqiyi-drama/config",
        icon: FineTune,
      },
    ],
  },
  {
    title: "百度",
    items: [
      {
        title: "传剧",
        route: "baidu-drama/service",
        icon: Terminal,
      },
      {
        title: "配置管理",
        route: "baidu-drama/config",
        icon: FineTune,
      },
    ],
  },
  {
    title: "抖音",
    items: [
      {
        title: "传剧",
        route: "douyin-drama/service",
        icon: Terminal,
      },
      {
        title: "配置管理",
        route: "douyin-drama/config",
        icon: FineTune,
      },
    ],
  },
  {
    title: "TikTok",
    items: [
      {
        title: "传剧",
        route: "tiktok-drama/service",
        icon: Terminal,
      },
      { title: "二创", route: "tiktok-drama/netdisk", icon: CloudUpload },
      {
        title: "配置管理",
        route: "tiktok-drama/config",
        icon: FineTune,
      },
    ],
  },
  {
    title: "拼多多",
    items: [
      {
        title: "传剧",
        route: "pinduoduo-drama/service",
        icon: Terminal,
      },
      { title: "改剧", route: "pinduoduo-drama/repair", icon: List },
      { title: "视频分析", route: "pinduoduo-drama/script-ai", icon: FineTune },
      {
        title: "配置管理",
        route: "pinduoduo-drama/config",
        icon: FineTune,
      },
    ],
  },
  {
    title: "YouTube",
    items: [
      { title: "任务列表", route: "youtube-drama/service", icon: Terminal },
      { title: "添加任务", route: "youtube-drama/create", icon: CloudUpload },
      { title: "账号管理", route: "youtube-drama/accounts", icon: List },
      { title: "配置管理", route: "youtube-drama/config", icon: FineTune },
    ],
  },
];

export const navigationGroups: NavigationGroup[] = platformNavigationGroups.map((group) => {
  const { id, serviceRoute } = platformForPath(group.items[0].route);
  const items = [...group.items];
  const serviceIndex = items.findIndex(item => item.route === serviceRoute);
  const collectionIndex = items[serviceIndex + 1]?.route.endsWith("/repair") ? serviceIndex + 2 : serviceIndex + 1;
  items.splice(collectionIndex, 0, {
    title: "采集", route: `${id}/collection`, icon: UserSearchIcon,
  });
  items.push({ title: "实时日志", route: `${id}/logs`, icon: FileTerminalIcon });
  return { ...group, items };
});

const registeredRoutes = new Set<string>([
  ...appRoutes,
  ...navigationGroups.flatMap(group => group.items.map(item => item.route)),
]);

export function isAppRoute(route: string): route is AppRoute {
  return registeredRoutes.has(route);
}

export function platformForPath(route: string) {
  return (
    platformNavigation.find((platform) => route.startsWith(`${platform.routePrefix}/`)) ??
    platformNavigation[0]
  );
}
