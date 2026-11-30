import type {Translate} from './i18n';

export const CodecBestQuality: PreferredCodec = {mimeType: 'BEST_QUALITY'};
export const CodecDefault: PreferredCodec = {mimeType: 'DEFAULT'};

export const codecName = (mimeType: string, t: Translate): string => {
    switch (mimeType) {
        case CodecBestQuality.mimeType:
            return t('quality.best');
        case CodecDefault.mimeType:
            return t('quality.default');
        default:
            return mimeType;
    }
};

export const resolveCodecPlaceholder = (
    codec: PreferredCodec | undefined
): PreferredCodec | undefined => {
    switch (codec?.mimeType) {
        case CodecBestQuality.mimeType:
            return {
                mimeType: 'video/VP9',
                sdpFmtpLine: 'profile-id=2',
            };
        case CodecDefault.mimeType:
            return undefined;
        default:
            return codec;
    }
};

export interface Settings {
    name?: string;
    preferCodec?: PreferredCodec;
    framerate: number;
    width: number;
    height: number;
}
export interface PreferredCodec {
    mimeType: string;
    sdpFmtpLine?: string;
}

const SettingsKey = 'roomcastSettings';
const NameCookie = 'roomcast_name';
const NameCookieMaxAge = 60 * 60 * 24 * 365 * 2;

/** The presenter name lives in a cookie so it is remembered on every visit. */
const loadNameCookie = (): string | undefined => {
    const match = document.cookie.split('; ').find((c) => c.startsWith(NameCookie + '='));
    if (!match) return undefined;
    try {
        return decodeURIComponent(match.slice(NameCookie.length + 1)) || undefined;
    } catch {
        return undefined;
    }
};

const saveNameCookie = (name: string | undefined) => {
    const secure = window.location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = name
        ? `${NameCookie}=${encodeURIComponent(name)}; Max-Age=${NameCookieMaxAge}; Path=/; SameSite=Lax${secure}`
        : `${NameCookie}=; Max-Age=0; Path=/; SameSite=Lax${secure}`;
};

export const loadSettings = (): Settings => {
    const settings: Partial<Settings> = JSON.parse(localStorage.getItem(SettingsKey) ?? '{}') ?? {};

    const defaults: Settings = {
        framerate: 30,
        width: 0,
        height: 0,
    };

    if (settings && typeof settings === 'object') {
        return {
            name: loadNameCookie() ?? settings.name?.toString(),
            framerate: settings.framerate ?? defaults.framerate,
            preferCodec: settings.preferCodec ?? CodecDefault,
            width: settings.width ?? defaults.width,
            height: settings.height ?? defaults.height,
        };
    }
    return {...defaults, name: loadNameCookie()};
};

export const saveSettings = (settings: Settings): void => {
    saveNameCookie(settings.name);
    localStorage.setItem(SettingsKey, JSON.stringify(settings));
};
