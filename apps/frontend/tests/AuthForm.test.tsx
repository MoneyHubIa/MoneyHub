import { fireEvent, render, screen } from '@testing-library/react-native';
import { AuthForm } from '../src/components/AuthForm';

describe('AuthForm', () => {
  test('blocks empty or malformed credentials without calling authentication', async () => {
    const onSubmit = jest.fn();
    await render(<AuthForm mode="login" onSubmit={onSubmit} />);
    expect(screen.getByRole('button', { name: 'Entrar' })).toBeDisabled();
    await fireEvent.changeText(screen.getByLabelText('Email'), 'invalid@');
    await fireEvent.changeText(screen.getByLabelText('Senha'), ' secret ');
    await fireEvent.press(screen.getByRole('button', { name: 'Entrar' }));
    expect(onSubmit).not.toHaveBeenCalled();
    await fireEvent.changeText(screen.getByLabelText('Email'), ' user@example.com ');
    await fireEvent.press(screen.getByRole('button', { name: 'Entrar' }));
    expect(onSubmit).toHaveBeenCalledWith('user@example.com', ' secret ');
  });
  test('submits email and password for login', async () => {
    const onSubmit = jest.fn().mockResolvedValue(undefined);
    await render(<AuthForm mode="login" onSubmit={onSubmit} />);

    await fireEvent.changeText(screen.getByLabelText('Email'), 'person@example.com');
    await fireEvent.changeText(screen.getByLabelText('Senha'), 'firebase-only');
    await fireEvent.press(screen.getByRole('button', { name: 'Entrar' }));

    expect(onSubmit).toHaveBeenCalledWith('person@example.com', 'firebase-only');
  });

  test('submits valid login credentials from the password field keyboard', async () => {
    const onSubmit = jest.fn().mockResolvedValue(undefined);
    await render(<AuthForm mode="login" onSubmit={onSubmit} />);

    const password = screen.getByLabelText('Senha');
    await fireEvent(password, 'submitEditing');
    expect(onSubmit).not.toHaveBeenCalled();

    await fireEvent.changeText(screen.getByLabelText('Email'), 'person@example.com');
    await fireEvent.changeText(password, 'firebase-only');
    await fireEvent(password, 'submitEditing');

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith('person@example.com', 'firebase-only');
  });

  test('blocks registration when password confirmation differs', async () => {
    const onSubmit = jest.fn();
    await render(<AuthForm mode="register" onSubmit={onSubmit} />);

    await fireEvent.changeText(screen.getByLabelText('Email'), 'person@example.com');
    await fireEvent.changeText(screen.getByLabelText('Senha'), 'firebase-only');
    await fireEvent.changeText(screen.getByLabelText('Confirmar senha'), 'different');
    await fireEvent.press(screen.getByRole('button', { name: 'Criar conta' }));

    expect(screen.getByText('As senhas nao coincidem.')).toBeOnTheScreen();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  test('shows a friendly message when the registration email is already in use', async () => {
    const firebaseMessage =
      'Firebase: Error (auth/email-already-in-use).';
    const onSubmit = jest.fn().mockRejectedValue(
      Object.assign(new Error(firebaseMessage), {
        code: 'auth/email-already-in-use'
      })
    );
    await render(<AuthForm mode="register" onSubmit={onSubmit} />);

    await fireEvent.changeText(
      screen.getByLabelText('Email'),
      'person@example.com'
    );
    await fireEvent.changeText(
      screen.getByLabelText('Senha'),
      'firebase-only'
    );
    await fireEvent.changeText(
      screen.getByLabelText('Confirmar senha'),
      'firebase-only'
    );
    await fireEvent.press(screen.getByRole('button', { name: 'Criar conta' }));

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Este e-mail já está em uso.'
    );
    expect(screen.queryByText(firebaseMessage)).not.toBeOnTheScreen();
  });
});
