import { Component, type ComponentType, type ReactNode } from "react";

interface Props {
  /** Shown in logs to identify the failing contribution. */
  name: string;
  children: ReactNode;
  /** A function gets the error and `retry`, which renders the children again. */
  fallback?: ReactNode | ((error: Error, retry: () => void) => ReactNode);
}

/** Isolates contributed UI so one failing feature can't take down the shell. */
export class ErrorBoundary extends Component<Props, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error(`[workbench] ${this.props.name} crashed`, error);
  }

  retry = () => this.setState({ error: null });

  render() {
    const { error } = this.state;
    if (error) {
      const { fallback } = this.props;
      return typeof fallback === "function" ? fallback(error, this.retry) : (fallback ?? null);
    }
    return this.props.children;
  }
}

/** Renders a component supplied through a slot or contribution. */
export function Slot<P extends object = object>({ component: C, ...props }: { component: ComponentType<P> } & P) {
  return <C {...(props as P)} />;
}
