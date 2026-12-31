export const METRICS_METER_NAME: "servable";
export function createMetrics({ currentMeterProviderOf, meterName, logger, }?: {
    currentMeterProviderOf?: () => any;
    meterName?: string;
    logger?: {
        error: (...args: any[]) => void;
    };
}): {
    /**
     * @param {string} name
     * @param {{ description?: string }} [options]
     */
    counter: (name: string, options?: {
        description?: string;
    }) => any;
    /**
     * @param {string} name
     * @param {{ description?: string, bucketBoundaries?: number[] }} [options]
     */
    histogram: (name: string, options?: {
        description?: string;
        bucketBoundaries?: number[];
    }) => any;
    /**
     * @param {string} name
     * @param {{ description?: string }} [options]
     */
    gauge: (name: string, options?: {
        description?: string;
    }) => any;
};
export namespace NoOpMetrics {
    function counter(name: any): {
        name: any;
        add: () => void;
    };
    function histogram(name: any): {
        name: any;
        record: () => void;
    };
    function gauge(name: any): {
        name: any;
        set: () => void;
    };
}
export namespace MetricsContract {
    export function counter_1(name: string, options?: {
        description?: string;
    }): any;
    export { counter_1 as counter };
    export function histogram_1(name: string, options?: {
        description?: string;
        bucketBoundaries?: number[];
    }): any;
    export { histogram_1 as histogram };
    export function gauge_1(name: string, options?: {
        description?: string;
    }): any;
    export { gauge_1 as gauge };
}
export default MetricsContract;
