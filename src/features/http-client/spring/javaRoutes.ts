import { registerJaxrsEndpointProvider } from "../jaxrs/routeIndex";
import { registerMicronautEndpointProvider } from "../micronaut/routeIndex";
import { registerSpringEndpointProvider } from "./routeIndex";

export function registerJavaEndpointProviders(): () => void {
  const disposers = [
    registerSpringEndpointProvider(),
    registerJaxrsEndpointProvider(),
    registerMicronautEndpointProvider(),
  ];
  return () => disposers.reverse().forEach((dispose) => dispose());
}
