import { z } from 'zod';
export declare const stationConfigSchema: z.ZodObject<{
    harar: z.ZodObject<{
        socket: z.ZodString;
    }, z.core.$strict>;
    models: z.ZodObject<{
        anthropic: z.ZodOptional<z.ZodObject<{
            key: z.ZodString;
        }, z.core.$strict>>;
        claude: z.ZodOptional<z.ZodObject<{
            token: z.ZodString;
        }, z.core.$strict>>;
    }, z.core.$strict>;
    secrets: z.ZodOptional<z.ZodUnknown>;
    human: z.ZodOptional<z.ZodString>;
}, z.core.$strict>;
export type StationConfig = z.infer<typeof stationConfigSchema>;
export declare const STATION_EXAMPLE: string;
/** station.json, or undefined when there is none and `optional` says that's fine. */
export declare function loadStationConfig(configDir: string): Promise<StationConfig>;
export declare function loadStationConfig(configDir: string, options: {
    optional: true;
}): Promise<StationConfig | undefined>;
