import type { ContainerRuntimeClient } from 'testcontainers';
import { getContainerRuntimeClient, ImageName } from 'testcontainers';
import { PG_VERSIONS } from './utils';

const PULL_ATTEMPTS = 3;
const PULL_RETRY_DELAY_MS = 2000;

/**
 * Pulls the image unless it is already present, then checks that Docker really has it:
 * testcontainers resolves a pull when the stream ends, even if the stream ended on an error.
 */
async function pullImage(
  client: ContainerRuntimeClient,
  imageName: ImageName
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await client.image.pull(imageName);
      await client.image.inspect(imageName);
      return;
    } catch (error) {
      if (attempt >= PULL_ATTEMPTS) {
        throw new Error(
          `Could not pull ${imageName.string} after ${PULL_ATTEMPTS} attempts`,
          { cause: error }
        );
      }

      await new Promise((resolve) => {
        setTimeout(resolve, PULL_RETRY_DELAY_MS * attempt);
      });
    }
  }
}

/**
 * Pulls every PostgreSQL image the integration tests use, once, before any test file runs.
 *
 * Without this, each Vitest worker pulls the images on its own first container start. The
 * workers are separate processes, so the image lock testcontainers keeps per process cannot
 * order those pulls, and a container can be created before its image is in place:
 * `(HTTP code 404) no such container - No such image: postgres:17-alpine`.
 */
export default async function setup(): Promise<void> {
  const client = await getContainerRuntimeClient();

  await Promise.all(
    PG_VERSIONS.map((version) =>
      pullImage(client, ImageName.fromString(`postgres:${version}-alpine`))
    )
  );
}
