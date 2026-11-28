import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';

function mockJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function mockWavResponse(voiceId = 'en_US-lessac-medium', duration = '2.45'): Response {
  const bytes = new Uint8Array(64);
  return new Response(bytes, {
    status: 200,
    headers: {
      'Content-Type': 'audio/wav',
      'X-Voice-Id': voiceId,
      'X-Sample-Rate': '22050',
      'X-Audio-Duration-Sec': duration,
    },
  });
}

describe('Piper TTS Frontend Interactions', () => {
  const fetchMock = vi.fn();
  const playMock = vi.fn().mockResolvedValue(undefined);
  const pauseMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(playMock);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(pauseMock);

    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/health')) {
        return mockJsonResponse({
          status: 'ok',
          offline: true,
          provider: 'CPUExecutionProvider',
          default_voice: 'en_US-lessac-medium',
          model_ready: true,
          voices_available: 2,
          cached_models_loaded: 1,
        });
      }
      if (url.endsWith('/api/voices')) {
        return mockJsonResponse({
          default_voice: 'en_US-lessac-medium',
          count: 2,
          voices: [
            {
              id: 'en_US-lessac-medium',
              sample_rate: 22050,
              language: 'en_US',
              quality: 'medium',
              num_speakers: 1,
            },
            {
              id: 'en_GB-alba-medium',
              sample_rate: 22050,
              language: 'en_GB',
              quality: 'medium',
              num_speakers: 1,
            },
          ],
        });
      }
      if (url.endsWith('/api/tts')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { voice?: string };
        return mockWavResponse(parsed.voice ?? 'en_US-lessac-medium', '2.50');
      }
      return mockJsonResponse({ error: 'not_found', detail: 'Not found' }, 404);
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    fetchMock.mockReset();
    playMock.mockReset();
    pauseMock.mockReset();
  });

  it('loads voices and health, changes voice and speed, generates speech, plays, seeks, and downloads WAV', async () => {
    const user = userEvent.setup();
    render(<App apiBaseUrl="http://127.0.0.1:8000" />);

    await waitFor(() => {
      expect(screen.getByTestId('backend-status')).toHaveTextContent(
        'Offline CPU Ready (CPUExecutionProvider)'
      );
    });

    const voiceSelect = screen.getByLabelText(/local voice model/i) as HTMLSelectElement;
    await waitFor(() => expect(voiceSelect.value).toBe('en_US-lessac-medium'));

    // Change voice dropdown
    await user.selectOptions(voiceSelect, 'en_GB-alba-medium');
    expect(voiceSelect.value).toBe('en_GB-alba-medium');

    // Use speed preset and verify speed display
    await user.click(screen.getByRole('button', { name: '1.25x' }));
    expect(screen.getByTestId('speed-value')).toHaveTextContent('1.25x');

    // Generate Speech
    await user.click(screen.getByRole('button', { name: /generate speech/i }));

    await waitFor(() => {
      expect(screen.getByTestId('generation-status')).toHaveTextContent('WAV ready');
    });

    // Verify request payload sent to local FastAPI backend
    const ttsCall = fetchMock.mock.calls.find(([u]) => String(u).endsWith('/api/tts'));
    expect(ttsCall).toBeDefined();
    expect(JSON.parse(String(ttsCall?.[1]?.body))).toEqual({
      text: 'Hello! Welcome to my own offline text-to-speech engine.',
      voice: 'en_GB-alba-medium',
      speed: 1.25,
    });

    // Playback buttons enabled & responsive
    const playBtn = screen.getByRole('button', { name: /play audio/i });
    const stopBtn = screen.getByRole('button', { name: /stop audio/i });
    const rewindBtn = screen.getByRole('button', { name: /rewind 5 seconds/i });
    const forwardBtn = screen.getByRole('button', { name: /forward 5 seconds/i });
    const muteBtn = screen.getByRole('button', { name: /mute audio/i });
    const downloadBtn = screen.getByRole('button', { name: /download wav/i });

    expect(playBtn).toBeEnabled();
    expect(stopBtn).toBeEnabled();
    expect(downloadBtn).toBeEnabled();

    await user.click(playBtn);
    expect(playMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: /pause audio/i })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /pause audio/i }));
    expect(pauseMock).toHaveBeenCalled();

    await user.click(forwardBtn);
    await user.click(rewindBtn);
    await user.click(muteBtn);
    expect(screen.getByRole('button', { name: /unmute audio/i })).toBeInTheDocument();

    await user.click(stopBtn);
    expect(screen.getByTestId('generation-status')).toHaveTextContent('Stopped');

    // Download WAV triggers anchor download
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await user.click(downloadBtn);
    expect(clickSpy).toHaveBeenCalledTimes(1);
  });

  it('validates empty text, supports Clear/Sample, and handles backend/API errors clearly', async () => {
    const user = userEvent.setup();
    render(<App apiBaseUrl="http://127.0.0.1:8000" />);

    await waitFor(() => {
      expect(screen.getByTestId('backend-status')).toHaveTextContent('Offline CPU Ready');
    });

    // Clear text and attempt generation -> clear inline alert
    await user.click(screen.getByRole('button', { name: /clear/i }));
    expect(screen.getByLabelText(/text to speak/i)).toHaveValue('');

    await user.click(screen.getByRole('button', { name: /generate speech/i }));
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Please enter some text before generating speech.'
    );

    // Dismiss alert and load sample text
    await user.click(screen.getByRole('button', { name: /dismiss error/i }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /sample/i }));
    expect((screen.getByLabelText(/text to speak/i) as HTMLTextAreaElement).value.length).toBeGreaterThan(20);

    // Refresh voices + check connection buttons trigger backend fetches
    const initialCalls = fetchMock.mock.calls.length;
    await user.click(screen.getByRole('button', { name: /refresh voice list/i }));
    await user.click(screen.getByRole('button', { name: /check backend health/i }));
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(initialCalls + 3);

    // Simulated backend error on POST /api/tts renders server detail cleanly
    fetchMock.mockImplementationOnce(async () =>
      mockJsonResponse({ error: 'voice_not_found', detail: "Voice model 'bad' is not installed locally." }, 404)
    );
    fireEvent.click(screen.getByRole('button', { name: /generate speech/i }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        "Voice model 'bad' is not installed locally."
      );
    });
  });

  it('allows cancelling an in-flight generation cleanly', async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/health')) {
        return mockJsonResponse({
          status: 'ok',
          offline: true,
          provider: 'CPUExecutionProvider',
          default_voice: 'en_US-lessac-medium',
          model_ready: true,
          voices_available: 1,
          cached_models_loaded: 1,
        });
      }
      if (url.endsWith('/api/voices')) {
        return mockJsonResponse({
          default_voice: 'en_US-lessac-medium',
          count: 1,
          voices: [
            {
              id: 'en_US-lessac-medium',
              sample_rate: 22050,
              language: 'en_US',
              quality: 'medium',
              num_speakers: 1,
            },
          ],
        });
      }
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    render(<App apiBaseUrl="http://127.0.0.1:8000" />);
    await waitFor(() => {
      expect(screen.getByTestId('backend-status')).toHaveTextContent('Offline CPU Ready');
    });

    await user.click(screen.getByRole('button', { name: /generate speech/i }));
    const cancelBtn = await screen.findByRole('button', { name: /cancel generation/i });
    await user.click(cancelBtn);

    await waitFor(() => {
      expect(screen.getByTestId('generation-status')).toHaveTextContent('Generation cancelled');
    });
  });

  it('displays clear offline indicator when disconnected and continues synthesizing locally', async () => {
    const user = userEvent.setup();
    vi.spyOn(Navigator.prototype, 'onLine', 'get').mockReturnValue(false);

    render(<App apiBaseUrl="http://127.0.0.1:8000" />);

    await waitFor(() => {
      expect(screen.getByTestId('network-offline-indicator')).toHaveTextContent(
        'Network: Offline (Local TTS Active)'
      );
      expect(screen.getByTestId('backend-status')).toHaveTextContent('Offline CPU Ready');
    });

    await user.click(screen.getByRole('button', { name: /generate speech/i }));
    await waitFor(() => {
      expect(screen.getByTestId('generation-status')).toHaveTextContent('WAV ready');
    });
  });
});
